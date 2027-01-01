# Changelog

All notable changes to this project will be documented in this file.

> Full history for versions prior to v0.7.0: [CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md)

## [Unreleased]

### Documentation

- Retired completed/closed design records from `docs/designs/` (preserving final architectural invariants in `DD.md`, `HLD.md`, `ADR.md`, `FEATURE_LIST.md`, and `KNOWN_ISSUES.md`).
- Added a bilingual `v0.7.x → v0.8.0` cross-minor-version installation and upgrade guide in `public_docs/getting-started/installation.md` and `installation.zh-CN.md`, updated macOS Apple Silicon vs. Intel `ripgrep` guidance in `public_docs/configuration/sandbox*.md`, added `packages/host/README.md`, streamlined package and public docs READMEs, and aligned manual topics to `v0.8.0-beta.1` / `kodax/2` revision 13.

---

## [0.8.0-beta.1] - 2026-12-31

Install the first 0.8.0 beta with `npm install -g @kodax-ai/kodax@beta`.

### Added

- Attach images to `prompt.ephemeral` for one Run without saving them to the
  Session history. Upload them with `blob.begin({ ephemeral: true })` after
  negotiating `kodax/2` revision 12 or higher.
- At revision 13, set `budget.maxProviderAttempts` to bound requests per
  model turn, including retries and recovery. The lower of the Session and
  input limits wins. Follow retries in `activity.providerRetry`.

### Fixed

- The Codex CLI bridge now starts and resumes sessions on CLI 0.179.0.
  It passes `--sandbox workspace-write` before `resume` and preserves explicit
  sandbox options. Thanks to [@liuzheming](https://github.com/liuzheming)
  for [#4](https://github.com/icetomoyo/KodaX/pull/4).
- Embedded SDK prompts, reminders and stall recovery now reflect the tools
  available to the Worker. Host tools with built-in names keep their own identity.
- Run status updates share one asynchronous index lock. Temporary Session
  cleanup runs independently (ADR-114).
- Temporary images stay with the original input across tool turns. If that
  input disappears during compaction, the images and their captions are dropped
  instead of being attached to another message.

---

## [0.8.0-alpha.6] - 2026-12-24

Sixth pre-release of the `v0.8.0` line. Host protocol `kodax/2` remains at
revision 11. Install with `npm install -g @kodax-ai/kodax@alpha`.

### Added

- The Task Panel keeps active and pending todos, running subagents, and the
  latest three completed todos visible. Earlier completed todos and finished
  subagents beyond the visible three can be expanded independently.

### Fixed

- Unix trusted-text replacement preserves copyable metadata and the original
  ACL. Linux leaves kernel-managed security labels to the filesystem while
  preserving `security.capability`, user attributes, and POSIX ACLs. macOS
  leaves kernel-managed attributes and storage flags to the filesystem. A
  replacement of a file without an ACL clears any ACL it inherited.
- The REPL keeps subagent status current after the 150-item history window
  fills. Live durations and follow mode stay current in task, child-agent and
  shell-output views. Side chat updates when its history window is full.
- The context meter and warning colors use the effective auto-compaction
  threshold. A wide top bar also shows the model's larger physical window.

---

## [0.8.0-alpha.5] - 2026-12-23

Fifth pre-release of the `v0.8.0` line (Host protocol remains `kodax/2`
revision 11). Refreshes model catalogs and presets to the 2026-12-23 snapshot
(Claude 5.6, GPT-6.3 Astra, Kimi K3.2 Flash, Qwen 4 & 43 presets, cross-provider
GLM-5.4, MiniMax `DeepSeek-Flash`, MiMo `mimo-v2.6-pro-ultraspeed`, Ark Doubao
Seed 2.1), cuts first-turn RepoIntel scans, `session.list` lock-queue stalls,
and large-session read/settings I/O, and hardens session read/sidecar cache
isolation, legacy headerless settings reads, `git rm --cached` porcelain
handling, and Windows `watchSessions` transient error resilience. Version bumped
to `0.8.0-alpha.5` across the root and workspace packages.

### Added

- **Model catalog refresh & Kimi K3.2 Flash routes (`ebcd46eb9`)**:
  - **Anthropic**: added `claude-opus-5-6` and `claude-sonnet-5-6` (1M context,
    128K output ceiling, `medium` default effort) on the native history path,
    plus `schema_enforcement_failed` stop-reason retry and strict-tool fallback
    (default remains `claude-sonnet-5-5`).
  - **OpenAI & Codex CLI**: added `gpt-6.3-astra` (1.05M context, 128K output
    ceiling, `low`..`max` always-on effort, long-context pricing above 272K
    marked unknown; default remains `gpt-6.2-sol`).
  - **Kimi & Kimi Code**: added `kimi-k3.2-flash` and `k3.2-flash` (1M
    context/ceiling, always-on thinking with `low`/`high`/`max` efforts
    defaulting to `high`, native image input, official CNY estimate and nominal
    USD usage-value rates; `kimi-code/k3.2-flash` live-verified for streaming,
    efforts, image input, and multi-turn thinking + tool-result replay).
  - **Presets & domestic/coding catalogs**: added `qwen-token-plan-individual-cn`
    (43 presets total) and updated Qwen Token Plan preset gateways to
    `token-plan.maas.{qwencloudapi,qianwenaiapi}.com`; added `qwen4-max` and
    `qwen4-35b-a3b` (`qwen` / `qwen-token-plan`), `glm-5.4` across `zhipu` /
    `zhipu-coding` / `zai-coding` / `qwen-token-plan` / `ark-coding` (1M
    context, 131K / 128K output, always-on thinking, image input),
    `kimi-k3.1-pro` (`qwen-token-plan`), `DeepSeek-Flash` (`minimax-coding`,
    `videoInput: false`), `deepseek-v4.1-flash-1214` (`qwen-token-plan` /
    `ark-coding`), `mimo-v2.6-pro-ultraspeed` (`mimo` / `mimo-coding`), and
    `doubao-seed-2.1-pro` / `doubao-seed-2.1-lite` / `doubao-seed-evolving`
    (`ark-coding`).

### Changed & Performance

- **RepoIntel TTFT & single-flight Git status (`64a1a2e9b`)**:
  short-circuited non-Git `changed_scope` checks without scanning or writing
  artifacts, consolidated Git status into a single-flight
  `git status --porcelain=v2 --branch` query, shared `{snapshot, changedScope}`
  across `buildManagedReasoningPlan` and `buildAutoRepoIntelligenceContext`,
  fixed `isNewSessionRunner` ordering in `runner-driven`, and added opt-in 60 s
  non-Git auto-context reuse with root-mtime and write-tool invalidation.
- **Host session `list()`, settings fast path, and bounded read caches (`64a1a2e9b`)**:
  - `FileSessionStorage.list()` skips redundant global location traversal when
    directory caches and topology witnesses hold, uses batched async
    `collectSessionWriterTopologyAsync` / `completeSessionLocationTraversalAsync`
    without weakening `.lock.queue` ABA fencing, and tunes summary concurrency
    to 64.
  - Added a `loadMetadataRequired` fast path for `getSettingsVersioned` so
    locked and existing sessions avoid full `.jsonl` reads while preserving
    admission / `not_found` / `data_changed` retry semantics.
  - Added bounded `StableFileIdentity`-validated caches for main `.jsonl`
    (2 entries / 20 MiB) and non-strict `.islands.jsonl` sidecars (2 entries /
    16 MiB), early no-op snapshot skips, and zero-string-copy structural cloning
    in `cloneSessionDataForRead`.
  - `watchSessions` unrefs timers/watchers on Windows and POSIX and runs
    Windows polling asynchronously.

### Fixed

- **Session read/sidecar cache isolation, legacy headerless settings, `git rm --cached`, and Windows watch errors (`643ffaf71`)**:
  - Isolated `archivedSidecarCache` on both write and hit via `clonePlainValue`
    (fixing `loadFullLineage` cache pollution), verified post-write
    `sessionReadCache` against `writeSessionInternal`'s synced handle identity
    (preventing stale A-under-B binding), removed the placeholder-blind early
    no-op skip in `mergeAndWriteInternal`, dropped `peek()` double-cloning, and
    flattened project-dir recheck nesting.
  - `getSettingsVersioned()` now falls back to full `loadRequired()` for legacy
    headerless JSONL sessions without a leading meta line, with unified
    `data_changed` retry logic in `session-admission`.
  - Preserved per-scope porcelain candidates before path deduplication in
    `packages/coding/src/repo-intelligence/index.ts` so `git rm --cached` staged
    deletions are not overwritten by untracked entries, and excluded an
    in-workspace RepoIntel storage directory (`KODAX_HOME` /
    `KODAX_REPO_INTELLIGENCE_STORAGE_DIR` inside `workspaceRoot`) from managed
    metadata scans and `changed_scope` reports (`ef6afafc8`).
  - Windows async directory polling in `watchSessions` now retains
    `lastSnapshot` and emits a diagnostic instead of false `remove` events on
    transient read errors, and `watchSessionsPosix` preserves pending `'add'`
    events when Linux inotify emits `IN_CREATE` (`'rename'`) followed
    immediately by `IN_MODIFY` (`'change'`) within the 100 ms debounce window
    (`32ee4bb5e`).

### Documentation

- `kodax_manual`, `public_docs/configuration/providers` (EN/ZH), `public_docs`
  index/deployment/SDK overview, trackers, `docs/test-guides/v0.8.0_TEST_GUIDE.md`,
  and `docs/features/v0.8.0.md` are aligned on `v0.8.0-alpha.5` (Host protocol
  `kodax/2` revision 11).

---

## [0.8.0-alpha.4] - 2026-12-23

Fourth pre-release of the `v0.8.0` line. Host protocol `kodax/2` moves to
revision 11 with unified `serialScope` / `haltSerialScope` for stateful Host
tools, `script_exec` renders `HostTool.outputSchema` as typed `Promise<Leaf<T>>`
with `$defs`/`$ref`/`allOf` TypeScript aliases, capability-gated Script prompts
and Session-scoped warm QuickJS Worker reuse (ADR-113), Host v2 eliminates
event-loop stalls and full session/run rescans, and the Windows effect Job
PowerShell fallback and release archive step are hardened for loaded runners.
Version bumped to `0.8.0-alpha.4` across the root and workspace packages.

### Added

- **Unified `serialScope` and scope failure halting (`kodax/2` revision 11, ADR-113)**:
  `lease.register` accepts optional `HostTool.serialScope` (`^[A-Za-z0-9_.-]{1,64}$`)
  so stateful tools sharing a domain run strictly sequentially across both
  `script` (`Promise.all`) and `direct` tool batches (including `sideEffect: 'none'`
  readonly tools), while distinct scopes still run concurrently.
  `lease.complete` accepts optional `HostToolResult.haltSerialScope`; setting
  `haltSerialScope: true` with `isError: true`, or receiving `host_tool_unknown`
  (`outcomeUnknown: true`), halts remaining same-scope calls in that cell or
  batch with `SERIAL_SCOPE_HALTED` without invoking their handlers, while
  ordinary `isError: true` preserves in-cell `if (r.isError)` fallback branching.
  Hosts at revision 10 or below reject both fields with `invalid_params`
  (`host_tool_serial_scope_unsupported`).
  [Host protocol spec](public_docs/sdk/host-protocol-spec.md#stateful-host-tool-serialization-revision-11)
- **Typed `Leaf<T>` Script signatures & fail-open leaf input validation (ADR-113)**:
  `buildScriptModelDescription` projects `HostTool.outputSchema` into generic
  `Promise<Leaf<T>>` signatures with deterministic, structurally deduplicated
  multiline TypeScript `type` aliases (including standard JSON Schema
  `$defs`/`$ref` and `allOf` composition, with depth/size guardrails), while
  `direct` mode keeps omitting `outputSchema`. `script_exec` leaf calls run
  fail-open JSON Schema path validation before dispatch and report exact paths
  (e.g. `steps[0].selector`) without invoking the handler.

### Changed & Performance

- **Capability-gated Script prompts & typed reading prose (ADR-113)**:
  `script_exec` concurrency (`Promise.all` vs sequential), reading guidance
  (`r.isError` + `r.json()` for all-typed surfaces), multi-page `store()` sample
  guidance, and shell/undo wording follow the exposed leaf tools while keeping
  full coding/retrieval surfaces unchanged.
- **Session-scoped warm QuickJS Worker & bracketed cell appends (ADR-113)**:
  each Session reuses a warm Node `Worker` with precompiled QuickJS WASM (LRU
  cap of 4 idle sessions, 60 s idle TTL, `.unref()`'d when idle) while creating
  a fresh `QuickJSRuntime`/`QuickJSContext` per cell and hard-terminating on
  timeout, cancellation, OOM, or error (compiled-JS microbenchmark P50 1.39 ms vs
  58.46 ms cold). In Host-owned Runs already bracketed by durable canonical
  snapshots, normal cell records append incrementally via
  `storage.appendSessionRecords` instead of forcing full-session rewrites.
- **Host v2 event-loop & rescan elimination**:
  - `run-status-index` updates active, recent and pending entries in place under
    the index lock (eliminating self-dirtying rescans) and adds a lock-free
    `activeOnly` async fast path; `admitRunStatus` invokes `onCommitted`
    synchronously on atomic rename so `deps.runs` never lags persisted
    `status.json`.
  - `HostDocument` splits refresh hints into `runs`, `interactions` and
    `sessions` channels with per-session targeted upserts, in-memory `lastRun`
    updates and a Host-shared sessions projection.
  - `FileSessionStorage` caches session summaries and directory listings with
    `StableFileIdentity` validation, skips wasted cross-project resume-index
    reads, replaces per-session sync lock-stat loops in
    `completeSessionLocationTraversal` with a single directory read, and yields
    during actor metadata scans.
  - Deduplicated `loadExecutable` within a single submit/start lock and added
    source-stamp-validated caching to `discoverSkills`.

### Fixed & Release Hardening

- **Windows effect Job PowerShell supervisor startup budget**: separated
  `NATIVE_TIMEOUT_MS` (15 s for the precompiled native helper) from
  `POWERSHELL_TIMEOUT_MS` (60 s for the PowerShell `Add-Type` C# fallback that
  exceeded 15 s on loaded shared CI runners in Release dispatch `50652003293`),
  and recorded `timeoutMs` in the startup diagnostic.
- **Host v2 Windows run-status atomic writes, snapshot & standalone Script cell**:
  avoided same-process Windows `EPERM` races between lock-free async `status.json`
  / `run-status-index.json` reads and synchronous `saveRunStatus` atomic renames
  (plus bounded `EPERM`/`EBUSY` retry for cross-process readers), kept recent
  terminal runs visible in `runtime.status.snapshot()` while narrowing only
  `preflight()` to unsettled phases, and kept `dist/script-cell.js` standalone
  (13.4 kB) without pulling `tool-dispatch.ts` or Node builtins into the worker.
- **Windows release archive retry & Git Bash probe budget**: the `win-x64`
  release archive step now runs `Compress-Archive` with `-ErrorAction Stop` and
  retries up to ten times (3 s apart) while an antivirus scanner holds a freshly
  built `kodax.exe`; the Git Bash heredoc output contract test uses a 30 s
  `probeTimeoutMs`.

### Documentation

- `kodax_manual`, `host-protocol-spec` (EN/ZH), READMEs, `public_docs`,
  trackers and `docs/features/v0.8.0.md` are aligned on `v0.8.0-alpha.4` and
  Host protocol `kodax/2` revision 11.

---

## [0.8.0-alpha.3] - 2026-12-20

Third pre-release of the `v0.8.0` line. Host protocol `kodax/2` moves to revision
10 with per-Run `prompt.ephemeral` reference context, Agent prompts and workspace
probes follow the Session's tool set (`FEATURE_345`), a provider can name its
own `fast` and `deep` tier models, and `sideQuery` resolves a tier in an isolated
request. Version bumped to `0.8.0-alpha.3` across the root and the workspace
packages.

### Added

- **Per-Run ephemeral reference context (`kodax/2` revision 10)**: `input.submit`
  takes `prompt.ephemeral`, up to 16 untrusted `{ key, text }` entries and 16,000
  characters in all, for reference state that changes from turn to turn (a
  screen or page snapshot, the editor viewport, the clock). The entries reach
  the model through the provider's native `ephemeralSuffix` on every iteration of
  that Run. They are never written to canonical history,
  `managedContextRetention`, fork, rewind or compaction, never forwarded to child
  Agents, and stripped from recovery checkpoints, so `run.recover` never replays
  a stale snapshot. Only `owner` and `service` callers may send them, each such
  input starts its own Run and rejects `delivery: 'steer'`, and a provider
  without `supportsEphemeralSuffix()` fails the Run before streaming instead of
  dropping the snapshot. `SessionPolicy.prompt` stays a `PromptSpec`, and a Host
  at revision 9 or below rejects `ephemeral` with `invalid_params`.
  [Host protocol spec](public_docs/sdk/host-protocol-spec.md#per-run-ephemeral-reference-context-revision-10)
- **Provider-level model tiers**: `providerModelTiers` in `config.json` (also
  accepted by `config.update`) maps a provider to its `fast` and `deep` models,
  and a custom provider can declare `fastModel` / `deepModel`. A tier resolves in
  this order: the caller's explicit model, the provider's own tier, the global
  `fastProvider` / `fastModel` and `deepProvider` / `deepModel` settings, the
  active model, then the provider default. Built-in providers ship no tier
  defaults, so an unconfigured tier keeps the active model. Child `model_hint`
  routing, Session title generation and `sideQuery` share the resolver. A tier
  that only names a model keeps the parent provider, and the child's route facts
  report `providerSource: 'parent'` with `modelSource: 'tier'`; they report
  `'tier'` only when the tier switches to another provider.
  [Custom providers](public_docs/configuration/custom-providers.md#fast-and-deep-tier-models)
- `sideQuery()` takes `tier`, `currentModel`, `modelTiers`, `sameProviderOnly`
  and `singleAttempt`, resolves the reasoning profile and output cap for the
  model it selected, returns the `provider` and `model` it used, and runs in its
  own `RunScopedConfig`, so an enclosing Run's `modelTiers` and `maxOutputTokens`
  do not reach it while its explicit credential scope is kept.
  [In-process guide](public_docs/sdk/in-process.md#routing-and-cost)
- Extension `tool:before` and `tool:after` hooks receive `ctx.abortSignal`, which
  aborts when the hook's own timeout (10 s and 30 s) fires or the enclosing Run
  stops. A hook invoked after an abort returns the cancelled result at once.

### Changed

- Agent prompts and workspace probes follow the tool set. A Session whose tools
  include no local file, Shell or Repo tool gets no write, Shell, relative-path,
  scratch-directory or sub-Agent termination guidance, and a new Session runs no
  `git` probe or directory snapshot. `AGENTS.md` still loads by `projectRoot`.
- The TUI restores the input history of the Session it resumes or switches to,
  and question, Plan and free-text cards wrap to the pane width and trim their
  options to the terminal height, so the bottom options and hints stay visible.

### Fixed

- `input.submit` with `prompt.context` lost its entries when the built-in
  managed context had no content of its own, as on a temporary tool-less
  Session. The managed Run context message is now kept, with its start marker as
  the header, and the entries persist across turns.
- `npm run typecheck` failed on three test files that `vitest` does not
  type-check: `side-query.test.ts` declared a provider name narrower than its
  stub and passed an argument the stub does not take, and the `sideQuery`
  isolation case of `sdk-contract-regressions.test.ts` read a `messages` field
  that `ClientSession` does not have, so its check read an empty transcript. It
  now reads the Session's conversation history.

### Documentation

- `kodax_manual` covers revision 10, the ephemeral context, the capability-gated
  prompts, model tiers, the hook `abortSignal` and the restored input history,
  and names `v0.8.0-alpha.3` as the current package version. The READMEs, the
  public docs index, the deployment guides and the SDK overview said protocol
  revision 9 where the Host speaks revision 10; the custom provider and
  in-process guides document the tier models.

---

## [0.8.0-alpha.2] - 2026-12-18

Second pre-release of the `v0.8.0` line. A provider answer cut off at its
output limit is resumed and kept instead of dropped, a custom relay can adopt
a built-in model's capabilities, and the TUI renders Markdown (tables, code
cards, headings, strikethrough), reaches the task panel and earlier user
queries from the keyboard, and switches or creates a Session while another is
still running. Version bumped to `0.8.0-alpha.2` across the root and the
workspace packages.

### Security & Release

- The `publish-npm` job of `release.yml` runs npm at the `verbose` level, so a
  refused OIDC token exchange names its reason, and its verification step
  waits up to twenty minutes for the registry to serve a published version
  (npm accepted the `0.8.0-alpha.1` publish fourteen minutes before serving
  it).

### Added

- **Built-in model capability presets on custom relays**:
  `models[].capabilityPreset: { provider, model }` on a custom provider entry
  (`createCustomProvider` or `provider.custom.upsert`) copies a built-in
  model's context and output limits, `maxOutputTokensField`, image cap and
  reasoning defaults onto a gateway model whose id may differ from the
  built-in one. The preset's reasoning defaults apply even when the connection
  sets `reasoning: 'none'`; `reasoning: 'none'` on the model itself disables
  them for that model, and the connection switch `supportsThinking: false`
  for every model. For token limits an explicit model field beats the
  connection default, which beats the preset. An unknown preset, or a built-in
  provider whose protocol or API differs from the connection's, is rejected.
  The gateway keeps its own URL, credentials and wire model id; official
  pricing, cache settings and reasoning replay stay separate.
  [Custom providers](public_docs/configuration/custom-providers.md#use-a-builtin-model-behind-a-gateway)
- TUI keyboard: `Ctrl+P` focuses the right task panel or opens the tasks
  overlay (`PgUp`/`PgDn` scroll it and typing returns to the input); with the
  transcript focused, `[` / `]` and `Alt+Up` / `Alt+Down` jump to the previous
  or next user query, which is drawn on a distinct band; `d` opens the diff of
  a selected edited row. The sessions, tasks, side-chat and help overlays no
  longer stack.
- TUI Markdown: GFM tables render with box borders and CJK-aligned columns,
  wrap proportionally when too wide and fall back to plain lines when
  impossibly narrow; code cards carry a background, gutter rails and dim
  language labels; headings, blockquotes, horizontal rules, strikethrough and
  list hanging indents are rendered, and a multi-word phrase inside a wide
  table cell can be found by the transcript search.
- TUI Session list: long lists render through a viewport window, and `/`
  filters by the full untruncated title, raw path, summary or id.
- TUI mid-run Session switching: over the Host client plane, `Ctrl+N` and
  `Ctrl+R` switch to or create a Session while a Run is still streaming. The
  running Session detaches and finishes in the background, an input submitted
  just before the switch still reaches its own Session, and the active Session
  stays stoppable with `Ctrl+C`.

### Changed

- A provider answer cut off at its output limit (`max_tokens` / `length`
  without a tool call) is resumed up to three times within the Run budget, a
  reply that produced only thinking included. The Session view reports
  `notice.code` `output_limit_continuing` while it recovers and
  `output_limit_exhausted` when the attempts are used, in place of the former
  `output_limit` notice; the continuation prompt stays internal and is not
  shown as a user message, and the retry event carries the physical provider
  request it belongs to. `finalText` joins the segments of one answer without a
  separator, a tool call starts a new answer, and every continuation shares
  one assistant item, so `item.read` on that settled item returns the whole
  answer. `finalTextTruncated` now refers only to the 64,000-unit preview.
  See [Host client](public_docs/sdk/host-client.md).
- TUI background shells: finished shells past three fold by default behind
  dimmed rows, with Clear and `c` to clear them; file links in the shell
  output overlay are BEL-terminated OSC 8 hyperlinks.
- TUI visual: WCAG AA dim and focus contrast without double-dimming, a visible
  cursor under `NO_COLOR`, no TopBar title when the sticky query header shows
  the same prompt, clickable TopBar pills on narrow terminals, and a deep
  orange tone from 90% context use.

### Fixed

- An answer that could not be finished after three continuations ended the
  Run as `completed` with only its last segment. It now ends with `status:
  'interrupted'` and the new outcome `code: 'output_limit'`, keeps its partial
  text as `finalText`, and omits `finalText` when no public text was
  produced. `RunResult.outputLimitReached` and `KodaXResult.outputLimitReached`
  mark such a result for SDK callers. The continuation counter resets once an
  answer completes, so the three attempts apply to each cut-off answer.
- `ask_user_question` options that carry `title`, `text`, `name` or only a
  `value` or `description` instead of `label` reach the dialog with a readable
  label. An option object without a usable `label` string used to render as
  `[object Object]`. An option with no string text at all is refused with a
  tool error before the dialog opens, and reserved values are checked after
  normalization.

### Documentation

- `kodax_manual` covers the capability presets, the truncated-answer recovery
  and the `Ctrl+P` and `[` / `]` keys, and names `v0.8.0-alpha.2` as the
  current package version.

---

## [0.8.0-alpha.1] - 2026-12-16

First pre-release of the `v0.8.0` line: Host library & v2-only protocol (`kodax/2` revision 9, v1 removed), exact Runtime Skill resolution & conditional managed admission (`FEATURE_344`), shared Host stdio bridge, cross-process multimodal `host_tool` image results, language-neutral Host protocol contract & conformance fixtures, five-core-package monorepo (`packages/host` extracted with zero import cycles), TUI v2 & REPL interaction unification, Session wake, notes-only memory, two-state `toolMode` (`script` default), native video input, live MCP progress & resource templates, first-class ACP server persistence, Stage 1+2 Session persistence write/read amplification optimization, and npm 12 supply-chain security with OIDC Trusted Publishing.

### Security & Release

- **FEATURE_262 (npm 12 install-time security & automatic GitHub Actions OIDC npm publishing)**:
  - Recorded root `package.json#allowScripts` deny policy (`esbuild: false`,
    `fsevents: false`) and switched every `npm ci` in `.github/workflows/ci.yml`
    and `.github/workflows/release.yml` to `npm ci --ignore-scripts`.
  - Added deterministic supply-chain gate `tests/supply-chain-security.test.mjs`
    and a Node 24 + `npm@12` compatibility and clean no-script consumer gate
    (`npm-12-compat`) in CI.
  - Added automatic job-scoped OIDC `publish-npm` (`id-token: write`, no
    `NPM_TOKEN` / `--otp`) right after GitHub Release in `release.yml`,
    reusing `scripts/release.mjs --tarball-dir=... --expected-tag=... --provenance`
    with idempotent already-published checks, SLSA provenance readback,
    `npm audit signatures`, and clean consumer smoke; local `npm run release`
    remains as manual 2FA break-glass fallback.
- The packaged Electron daemon gate speaks protocol v2. Its fixture and driver
  still used five retired v1 client shapes, which the v2 Host refuses: a
  `sessionId` on `session.create`, the retired `autoModeEngine` setting, a
  `runId` on `stats.tools`, a 300 s `run.wait` where one wait is bounded at
  60 s, and a client count compared with the `host.preflight` client list. The
  unit tier now runs the gate's query loop and client count against the
  published Host contract (Issue 490).
- The Intel macOS runners install `ripgrep` from the pinned official release.
  Homebrew builds no Intel macOS bottle, so `brew install ripgrep socat`
  resolved 21 formulae to build from source and stopped both `darwin-x64`
  jobs. Apple Silicon keeps Homebrew (Issue 491).

### Breaking

- **Minimum direct-upgrade migration floor raised to `>= v0.7.79` (`S3`)**:
  - Removed pre-v0.7.46 flat-pool session auto-migration, pre-v0.7.46 `permissionMode`
    startup self-heal writers, pre-v0.7.49 `.workflow.json` fallback, offline
    `kodax a2a migrate` / `migrate-tasks`, and pre-v0.7.79 bare `.lock.reclaim`
    cleanup while keeping all `v0.7.96`/`v0.7.97 -> 0.8.0` migrations intact.
  - Existing version-1 `<KODAX_HOME>/integrations/a2a.json` files remain readable
    and upcast in memory, writing back as version 2 on the first saved change.
- **Retired 0.7.x `@deprecated` API aliases and dead fields removed (`S4`)**:
  - Removed `ReasoningDepth`, `AutoModeRulesEvaluator`, `degradedContinue`,
    `activeAgentTasks` (use `activeAgentTurns`), `createWindowsTrustedTextMutationHost`
    (use `createTrustedTextMutationHost`), retired `semantic_prefetch` tracing
    mode, unused `CompactionConfig` percentage fields (`keepRecentPercent`,
    `protectionPercent`, `rollingSummaryPercent`), and five never-emitted 0.7.x
    ACP permission outcomes.
- FEATURE_322 narrows the `@kodax-ai/kodax/client` and `/runtime` exports.
  Use `KodaXHostClient`, `HostCallParams` and `HostCallResult` for v2 calls.
  The v1 product facade types, execution binding services and standalone
  `createExecutionProfile` builder are now internal. [SDK migration](docs/SDK_MIGRATION.md#sdk-公开导出面v080未发布)

- FEATURE_309 removes `@kodax-ai/kodax/experimental-memory`, the governed
  memory controller and reviewer APIs, and the `kodax memory` maintenance
  commands. `KODAX_MEMORY_NOTES=0` no longer selects a second store. Use
  `/memory` in the REPL or Host v2 `memory.list`, `memory.get`, `memory.approve`
  and `memory.forget`. The one-time readers preserve old memory and approved
  Skills. KodaX no longer writes to `memory-review-inbox/` and leaves its
  existing files on disk. [SDK migration](docs/SDK_MIGRATION.md#笔记记忆v080未发布)

- **Host protocol v1 removed (`0.8.0-alpha.1`, FEATURE_314 T15)**:
  - Removed the Host protocol v1 wire transport, dispatcher, schema sidecar
    (`dist/runtime-daemon-schema.json`), `kodaxRuntimeContracts` package
    metadata, and capability keys (`KODAX_RUNTIME_SDK_CAPABILITIES`,
    `supportsRuntimeCapability`, `RuntimeDaemonCapabilityUpgradeError`,
    `RuntimeDaemonDisconnectError`, `isRuntimeDaemonDisconnectError`,
    `RuntimePermissionScopeUpgradeRequiredError`, `RuntimeTransportBoundaryError`,
    `KODAX_DAEMON_PROTOCOL*`, `RUNTIME_DAEMON_*`, `listRuntimeDaemonSchemaMethods`).
  - Removed v1 client and Runtime connection entries from `@kodax-ai/kodax`,
    `@kodax-ai/kodax/client`, `@kodax-ai/kodax/runtime`, and
    `@kodax-ai/kodax/artifacts/client`:
    `ensureKodaXClient`, `connectKodaXClient`, `toKodaXProductClient`,
    `createKodaXRuntime`, `ensureKodaXRuntime`, `connectKodaXRuntime`,
    `createKodaXArtifactPort`, and
    the retired `execPolicy`/`autoReview` owner-bootstrap options
    (`RuntimeExecPolicyOptions`, `RuntimeAutoReviewOptions`). Use the v2 Host
    SDK (`ensureKodaXHostClient`, `connectKodaXHost`, `spawnKodaXHostClient`,
    `createKodaXHost`, `createKodaXArtifactHostPort`) instead; offline exit
    inspection `readKodaXClientExits`
    remains exported on `@kodax-ai/kodax/client`. See
    [docs/SDK_MIGRATION.md](docs/SDK_MIGRATION.md).
  - Removed pre-v2 launcher fallback; `ensureKodaXHostClient` refuses an active
    pre-v2 Host with `unavailable` (`host_too_old`) without killing it.
  - Removed the hidden `kodax daemon` CLI alias and the retired
    `kodax -s list|delete|delete-all|cleanup-acp` / `--apply-session-cleanup`
    management forms (FEATURE_318); use `kodax host` and `kodax sessions`
    (regular `-s <sessionId>` / `-s resume` are unchanged).
  - Version bumped to `0.8.0-alpha.1` across the root and workspace packages.
- The `@kodax-ai/kodax/agent` Runner no longer ends a run when a tool result
  carries `metadata.isTerminal: true`. Nothing in KodaX produced that signal.
  Return `endRun: {}` from the tool instead (`FEATURE_331`, ADR-102).
- `executeRunScopedTool` from `@kodax-ai/coding` resolves to a
  `StructuredToolResult` instead of the bare content, so a lent tool's
  `endRun` and `handoff` reach the Run. Read `.content` for what it returned
  before (`FEATURE_331`).
- A Session's work mode is `agent` or `coding`. `script` was never a work
  surface: it is an orthogonal tool orchestration mode controlled by
  `toolMode: 'script' | 'direct'` (FEATURE_330, ADR-101, protocol v2 revision
  `4 -> 5`, finalized at unreleased revision `6`), **defaulting to `'script'`**
  on both `agent` and `coding`. `session.settings.update` over the v2 Host
  protocol refuses `workMode: 'script'`, `toolMode: 'code_mode'` and
  `toolMode: 'code_mode_only'` with `invalid_params`; omit `toolMode` (or pass
  `toolMode: 'script'`) for script orchestration and pass `toolMode: 'direct'`
  for one-call-at-a-time native tool use. CLI `--work-mode script` and REPL
  `/work-mode script` keep working as compatibility aliases for coding with
  `toolMode: 'script'`, and legacy Sessions/Runs/recovery files persisted with
  `workMode: 'script'`, `'code_mode'` or `'code_mode_only'` are lazily
  normalized to `'script'`. `ClientSessionSettings.workMode` and
  `ClientRunStatus.workMode` no longer include `'script'`.
- `@kodax-ai/kodax/repl` no longer exports `App`, `SimpleApp`, `AppHandle`,
  `AppProps`, `AppState`, `StatusBar`, `SimpleStatusBar` and
  `StatusBarProps`. Nothing in KodaX rendered them; build a terminal UI on
  `runInkInteractiveMode` or on the v2 Host client instead.
- `lease.register` refuses a host tool whose name a built-in or extension
  tool already has, with `invalid_params`. That tool won every call, so the
  lent one never ran. A later KodaX that adds a built-in with your tool's
  name refuses its registration, so give host tools a name of your own, such
  as one with your app's prefix.
- `read`, `glob` and `grep` no longer read KodaX's credential stores
  (`auth.json`, `mcp-tokens/`, `mcp-clients/`) unless the Session runs
  under Full Access (ADR-091).

- `@kodax-ai/agent` no longer exports `runWithIdleYield` and its types, and
  `activity.managedTask` no longer has `idleWaiting` or `pendingChildren`
  (ADR-096). Without a Host, `spawn_agent` and `run_workflow` now wait in the
  tool call and return the child's result; with a Host, the child runs in the
  background and its report starts a new turn if the Run has ended.
- In-process SDK entries (`runKodaX`, `startKodaX`, `runManagedTask`,
  `KodaXClient`, `createKodaXTaskRunner`, `createDefaultCodingAgent`,
  `authorWorkflowViaWorker`, `runToolInvocation`) without `events.beforeToolExecute` now run only
  tools that declare `sideEffect: 'readonly'`, plus `todo_create`,
  `todo_update`, `create_goal`, `update_goal` and `skill`, which change only
  the session itself. A Skill loaded this way gets its `!`cmd`` blocks and
  hooks refused. Other calls return a tool
  result that says how to allow them, and the process gets one
  `KODAX_TOOL_APPROVAL_MISSING` warning. Pass the new `allowAll` export to
  run every tool as before. The Runtime, daemon, CLI and REPL are unchanged.
- Node 22.4 or later is required (ADR-080). Node 20 reached end of life on
  2026-04-30 and no longer gets security fixes. The standalone binaries still
  need no Node on the target machine. CI now tests Node 22 and 24.
- `kodax host status`, `stop` and `restart` report the Host's health as
  `ready`, `starting`, `draining`, `stopped`, `stale`, `unreachable` or
  `mismatch`, the words `kodax doctor` and REPL `/status runtime` use too.
  Scripts that read the JSON `health` field must change `healthy` to `ready`,
  `missing` to `stopped` and `unhealthy` to `unreachable`; the `stop` result
  `reason` changes the same way. `runtime.summary` in `status --json` names
  `pendingPermissions` `pendingInteractions`, which also counts questions, and
  adds `clients`.
- `kodax host status` exits 3 when no Host is running (`stopped` or `stale`)
  and 1 when the Host does not answer as itself (`unreachable` or
  `mismatch`). It exited 0 in every case.
- `kodax doctor` exits 1 when the Host does not answer as itself or the core
  config cannot be read. It exited 0 in every case. A stopped Host is not a
  failure.
- `kodax config`, `integrations`, `mcp`, `extensions`, `a2a`, `sandbox` and
  `execpolicy` print readable text. Scripts that parse their output must add
  `--json`, which prints the JSON document they printed before;
  `execpolicy --pretty` implies it. A failed `kodax integrations` check exits
  1 in both forms.
- A mistyped command line exits 2: an unknown command or option, a missing or
  extra argument, an invalid value. It exited 1, like a command that ran and
  failed. `kodax -h <topic>` with an unknown topic exits 2 too.
- `-n`/`--new`, `-y`/`--auto` and `--extension` are removed. Each one exits 2
  and says what to do instead: a new session is already the default; set
  `permissionMode` in the config or use `/mode`; register an extension with
  `kodax extensions add`.
- `kodax execpolicy check` takes the permission profile as `--permission-mode`.
  The documented `--mode` never worked from the command line, because
  `--mode` belongs to `kodax` itself.
- A bare `kodax memory` or `kodax skill` prints its help to stderr and exits 1,
  as every other command group does.
- In the REPL, `/repointel`, `/ri` and `/plan` are removed. Typing them points
  at `/repo-intel status` and `/mode plan`.
- KodaX no longer creates Skills on its own (ADR-085). Evals found that a
  learned Skill did no better than a note on a later task, and that notes
  alone capture as much from a session. Reflection after a run now saves
  procedures as memory notes. Removed with it: `/learn`, the learning inbox
  and status summary, `/workflow pending`, `/skill pending`,
  `runtime.learning`, `client.learning`, and the Host `learning.*` methods.
  Learned Skills no longer load. When a Host starts, each learned Skill you
  approved is copied once into `~/.kodax/skills/` as your own Skill; one
  you never approved is not. See `docs/SDK_MIGRATION.md`.
- After a Host restart, only `runs.recover` continues work stopped at a
  context checkpoint (ADR-095). An Agent turn a client started, its nested
  child turns and its Run now end `interrupted`, and so does a Workflow
  started with `workflows.start`, with its leaves. `agents.followup`
  no longer takes `resumeCheckpoint`, and the `actorCheckpointRecovery`
  capability is gone. To continue, send a new follow-up with an objective.

### Added

- **Exact Runtime Skill resolution & conditional managed admission (`FEATURE_344`, protocol v2 revision 9)**:
  - Added read-only `skill.resolve` returning six mutually exclusive deterministic
    states (`ready`, `blocked`, `not_found`, `ambiguous`, `unavailable`,
    `unsupported`), provenance verification (`verified` vs `local_unverified`),
    shadowing-bypass lookup by `(origin, provider?, key)`, `menuVisible` vs
    `eligibility` separation, and short-lived Host-scoped `evidence` tokens.
  - Extended `input.submit` with optional structured `skill: { target, evidence }`
    and conditional pure-data `text`: bypasses slash routing, expands user
    arguments literally in a single pass (preserving template-authored dynamic
    commands and Host approval gates), performs TOCTOU-free admission under the
    Session critical section (failing closed on `extension.reload`, `SKILL.md` /
    script edits, or tightened `session.policy.skills`), and recovers accepted
    receipts unconditionally via `input.get`.
  - Added optional `KodaXExtensionModule.id` (`providerId`), monotonic
    `registrationGeneration`, and length-prefixed `computeSkillRevision()`
    computed on demand only on exact-resolution paths; older rev 8 Hosts reject
    `input.submit({ skill })` fail-closed via `z.strictObject`.
- **Language-neutral Host v2 protocol contract & conformance fixtures (`FEATURE_343`, protocol v2 revision 8, updated to revision 9)**:
  - Published machine-readable `host-protocol.contract.json` and executable
    `host-protocol.conformance.json` fixtures via `@kodax-ai/kodax/protocol/contract.json`
    and `@kodax-ai/kodax/protocol/conformance.json`, accompanied by the
    language-neutral specification (`public_docs/sdk/host-protocol-spec.md` and
    `.zh-CN.md`) and audited GitHub Release assets (`kodax-host-protocol-v2-rev9.*.json`).
  - Covers all six server notifications, closed error/close codes, UTF-16 code-unit
    offsets, lease validation, and open-object forward-compatibility rules.
- **Cross-process multimodal `host_tool` image results (`FEATURE_342`, protocol v2 revision 8)**:
  - Host tools lent across process boundaries (including over shared stdio) can
    return image results via `blobId` in a single round-trip, automatically
    pinning into `.media`, participating in `VisualObservation` rolling retention,
    and projecting cleanly into `script_exec`.
- **Shared local Host stdio bridge (`FEATURE_341`)**:
  - Added `kodax host connect --stdio` so non-Node hosts (such as Rust/Python
    desktop apps) can connect to the user's shared local Host over an
    auth-free framed stdio channel without reimplementing launcher/IPC
    discovery or locking `~/.kodax`.
- **First-class ACP server capabilities (`FEATURE_340`, ADR-111, protocol v2 revision 7)**:
  - `newSession` immediately creates a Host `draft: true` Session with a stable
    `sessionId` and deferred `pendingDraftMcp` persistence (zero empty-draft
    orphan files). Added `loadSession` (bounded chronological replay via
    `history.read` + `item.read`), `unstable_resumeSession`, `unstable_listSessions`,
    and `session.mcpServers.update` (local-only, canonical-JSON no-op, busy
    `conflict`).
  - Exposed standard ACP `configOptions` (`mode`, `model`, `thought_level`) and
    compatible `models` with automatic `thought_level` reconciliation on model
    switch; removed `[ACP Server Error]` swallowing in favor of exact `StopReason`
    and JSON-RPC error mapping (`-32000`, `-32002`, `-32602`, `-32603` with
    structured `data.details`).
  - Added standing instructions (`_meta.kodax.systemPrompt.append`, CLI
    `--append-system-prompt-file <path>`, `PromptSpec` raised to 32,000 chars,
    `session.policy.update` `ifPrompt` guard), per-session isolated `--skill-dir`
    (`LocalSettings.skillDirs` + `skill.list` `sessionId`/`userInvocable`),
    multimodal image prompts (`promptCapabilities.image: true`), `/compact`
    interception, and `available_commands_update`.
- **Host workspace package extraction (`FEATURE_322`)**:
  - Extracted the Host engine, protocol v2, transports, sandbox, config and
    Session storage into `@kodax-ai/host` (`packages/host`, strictly independent
    of `@kodax-ai/repl`), split the monolithic `sdk-runtime.ts`, and enforced
    zero runtime and static/type workspace import cycles in CI.
- **MCP live tool call progress and resource reads (`FEATURE_319`, ADR-110, protocol v2 revision 7)**:
  - Live `notifications/progress` updates render on active tool items while
    running and are never persisted to history.
  - `mcp_search` and `mcp_describe` surface resource URI templates;
    `mcp_read_resource` reads expanded URIs losslessly and cancels on Run stop.
- **Script cell guest-only deadline and foreground `bash` timeout ceiling (`FEATURE_339`, ADR-109, protocol v2 revision 7)**:
  - The 60 s `script_exec` deadline counts QuickJS guest execution slices only
    (admitted host calls run under their own timeouts while pure guest loops
    still interrupt within the deadline).
  - Added monotonic `SessionPolicy.maxBashTimeoutSeconds` (`1..3600` s, default
    300 s) propagated across Host, Session, Run, and child Actors.
- **Native multimodal video input (`FEATURE_338`, ADR-108)**:
  - Added path-referenced `KodaXVideoBlock`, local video `read` support across
    10 container extensions (`.mp4`, `.mpeg`, `.mpg`, `.mov`, `.avi`, `.flv`,
    `.webm`, `.wmv`, `.3gp`, `.3gpp`; 4 KiB magic-byte verification, `.ts`/`.mts`/`.cts`
    excluded, 20 MiB default cap) and uniform tool-result video hoisting across
    OpenAI-compat, Anthropic-compat, Google Native, and Bedrock Converse.
  - Added custom-provider `videoInput` / `maxVideoBytes` (with `kodax setup --custom`
    support and validation rejecting `api: 'responses'`, `mistral`, `pi-messages`,
    and official Anthropic endpoints), multi-turn rolling video retention
    (`>30 MiB` or `>2` videos -> `<=20 MiB` and `<=1`), 4xx omission retry, and
    REPL `@path` video attachments.
- **Host v2 subagent identity, long-running `host_tool` cancellation, Run budgets & `web_fetch` hardening (`FEATURE_337`, ADR-107, protocol v2 revision 7)**:
  - Added `actorPath` / `actorTurnId` to `tool:before`, `tool:after`, and
    `path:read` for child Actors; non-specialist child Agents inherit the parent
    Session's `workMode`.
  - Hardened `capabilities.filesystem: 'none'` to exclude filesystem and shell
    tools; added per-tool `HostTool.timeoutMs` (`1_000..3_600_000` ms) and
    one-way `lease.cancel` with `{ signal }` cancellation in `answerToolCalls`.
  - Added `RunBudget.maxTokens` (`token_limit`) and `wrapUpOnLastIter`
    (`iteration_limit_wrapped_up`), blocked credential-bearing URLs in
    `web_fetch`, and added monotonic `SessionPolicy.allowPrivateNetwork`.
- **In-place Goal revision (`session.goal.update`)**:
  - Added Host v2 `session.goal.update` for updating a Session's goal in place.
- **Search worker offloading, async locks/bash spillover & Host loop monitoring**:
  - Offloaded `grep`, `glob`, and `code_search` traversal to `dist/search-worker.cjs`,
    converted file locks and Bash capture spillover to async I/O, added per-turn
    tool-output budgets and Host event-loop delay monitoring, and hardened
    compaction recovery, stall wrap-up, `host_tool` actor identity threading,
    Node 24 readline secret-prompt handling, and `/work-mode script` patching.
- Bounded `memorySeed` passthrough on compaction (zero extra LLM calls, zero
  protocol revision bump):
  - `boundCompactMemorySeed` in `@kodax-ai/agent` caps `objective` (`<= 1000`
    chars) and each string list (`<= 32` items, `<= 500` chars/item) before
    persistence and transport.
  - `CompactSessionResult` (`@kodax-ai/repl`), Host RPC `session.compact`
    result (`src/host-protocol/session.ts`), `onCompactedMessages`, and
    `context.compaction.finished` events now carry optional `memorySeed` so
    hosts can sync structured compaction decisions without reparsing summaries.
- Cross-Scene Taste Elevation (`FEATURE_335`, ADR-106, zero protocol revision
  bump):
  - L0 zero-delta universal taste kernel inside the Worker `guidance` text
    (first-turn token delta ≤ 0; omitted under `kodaxGuidance: 'omit'`) plus
    compaction summary preservation of confirmed design constraints and
    rejected complex alternatives.
  - L1 Fact-First ephemeral reflection on the managed AMA path (covering both
    default `script` and `direct` modes, non-persistent, prompt-cache safe,
    gated on `effort >= medium` and yielding to `endRun`) for substantive code
    mutations and research evidence gaps.
  - Visual dual-skill split: strengthened built-in `visual-review` (Check 0
    image verification, pixel-fact walkthrough, `0 error ≠ ship`, bounded
    re-verification with Rolling Image Retention) and new built-in
    `visual-craft` skill for creation/styling tasks (strictly excluded from
    bug-fix/fidelity tasks and individually controllable via
    `session.policy.skills`).
  - L2 fresh-context read-only review guidance using native
    `spawn_agent(read_only: true, model_hint: "deep")`, backed by atomic
    cross-provider child routing and nested `modelTiers` preservation.
- Deferred tool loading (`deferLoading: true`) and `host_tool` call correlation
  (`FEATURE_334`, ADR-105, protocol v2 revision 6).
  - In-process SDK tools (`LocalToolDefinition`), run-scoped tools
    (`RunScopedToolDefinition`) and lent tools (`HostTool`) accept optional
    `deferLoading: true` for infrequent tools. Deferred tools are omitted from
    `tools[]` from Turn 1 and advertised as sorted one-line summaries (first
    sentence of `description`) in `tool_search`'s description across both the
    direct and managed (AMA) paths. The model fetches full schemas with
    `tool_search("select:NAME")` and invokes them through `tool_call` (or direct
    name call) while `tools[]` stays byte-identical for prompt-cache stability.
    Built-in tools ignore `deferLoading`, Script cells exclude deferred leaves,
    hooks/approvals/Auto review/`endRun`/`handoff` see the original tool name
    and input, and missing built-in `tool_search`/`tool_call` falls back to
    resident exposure.
  - `lease.request` (`kind: 'host_tool'`) gains optional opaque `toolCallId`,
    matching `tool:before`/`tool:after` and `permission.toolCallId`
    (`<outerId>:<toolName>` for bridged calls). `callId` remains the key for
    `lease.complete`.
- A tool can tell the Auto reviewer what a call will act on (`FEATURE_332`,
  ADR-103, protocol v2 revision `5 -> 6`). An input such as `jobId: 'j-81'`
  does not say whether the job deploys to staging or production; the tool's
  owner can.
  - In process: `describeForReview(input, { signal, toolCallId })` on a tool
    definition. Run-scoped tools use `reviewFacts` and the extension
    runtime's `describeRunTool`.
  - Lent tools: `reviewFacts: true` on a `host_tool` lease tool. The Host asks
    with `lease.request(kind: 'host_tool_review')`; answer with
    `host.answerToolReviews`.
  - Visual environments: an adapter may implement `describeAction`, and
    `visual_act` passes the answer on.
  - The reviewer reads the answer beside the input, at most 1024 characters.
    It is asked only for calls that reach the reviewer model, and a throw, a
    3-second timeout or an absent client leaves the review as it was.
- A tool result can end the Run (`FEATURE_331`, ADR-102).
  - `StructuredToolResult.endRun?: { reason?: string }` completes the Run once
    the tool batch settles, without another model call. The Run is not marked
    cancelled: the outcome is `completed` / `complete`, and `signalReason` is
    set to `reason`.
  - Input that arrived during the batch takes precedence, and so do a
    `handoff` and a pause.
  - A call a handler or Script made itself never ends the Run.
  - `tool:after` keeps `endRun`, and a fail-closed hook drops it.
  - For direct Runner users, the same signal is `RunnerToolResult.endRun`.
    `RunResult.endedByTool` reports it, and the caller can veto it with the
    `holdRunOpen` option.
  - A `host_tool` lease answer carries the same control:
    `lease.complete(kind: 'host_tool').result` and the `HostToolHandler`
    return accept `endRun` and `handoff`. A malformed one is rejected with
    `invalid_params`. The fields ride protocol revision 5.
- The work surface and the tool orchestration shape are separate Session
  selections (`FEATURE_330`, ADR-101, protocol v2 revision `4 -> 5`, finalized
  with Phase 2 at unreleased revision `6`):
  - `toolMode: 'script' | 'direct'` joins `workMode` on
    `session.settings.get`/`update`. It **defaults to `'script'`** on both the
    `agent` and `coding` surfaces, and `null` clears an override back to the
    default `'script'`. A general Agent Session can now compose work in a
    script without pulling in the Coding built-ins or repo-intelligence prewarm.
    Safe fallback boundaries (child agents, side chats, and direct
    `runKodaX`/`startKodaX` entries) stay `'direct'`.
  - `toolMode` is not fixed by `workModeLocked`: it may change at any idle
    Session boundary via `session.settings.update`, CLI `--script` /
    `--no-script`, or REPL `/script [on|off]`. The switch invalidates the
    prompt cache.
  - Script v2 cell contract: `script_exec.description` lists callable leaves
    with concise TypeScript signatures; cell leaf results provide non-enumerable
    `r.text()` and `r.json()` helpers; `store()` omits `undefined` object
    properties like `JSON.stringify`; failed/timed-out/cancelled cells return
    bounded previews (`input <= 240`, `preview <= 160` chars) of already-settled
    calls to prevent unsafe replay; hidden leaves reject direct and bridged
    bypass calls (`bash` stays directly callable).
  - The interactive TUI renders `script_exec` calls as collapsible cards
    (code collapsed by default, header summarizing called tools, count, status
    and errors).
  - `lease.register` host tools take an optional `scriptCallable`. A tool that
    drives the client's own window or state can set `false` to stay directly
    callable while never being reachable from a script cell. Host and extension
    tools default to callable; built-ins stay out of the sandbox unless KodaX
    declares them in.
  - Selecting explicit `toolMode: 'script'` requires writable canonical Session
    storage and runs a tool-free, model-free availability check, failing closed
    with `script_executor_unavailable` when QuickJS cannot run.
  - `run.startTool({ tool: 'script_exec', input: { code, bindings } })` lets a
    Host run a deterministic cell without an LLM turn, with deep-frozen
    read-only `bindings`.
- Embedded Host extension contracts, meta-tool Session policies, provider
  verification, and tool runtime security hardening (`FEATURE_328`,
  `FEATURE_329`, ADR-100, protocol v2 revision `3 -> 4`):
  - **Tool runtime hardening & Bash spool parity (`FEATURE_328`)**:
    - `isBashReadCommandAutoAllowed` now blocks Windows `PATHEXT` current-directory
      script shadowing, dangerous `GIT_*`/`SSH_ASKPASS` env overrides,
      `git submodule`, symlinked `.git`/`.git/config`/`.gitmodules`,
      `config.worktree`, and external-execution keys in `.git/config` /
      `.gitmodules` (while preserving auto-allow for `git status`/`git diff`/`git log`
      in clean submodule repositories). Bare repositories found from the start
      directory and submodule git dirs under `.git/modules` are checked too;
      `alias.*` and merge-driver keys no longer block auto-allow.
    - `toolGlob` (and `toolGrep` `glob`) rejects escaping absolute, UNC, home,
      and `..` patterns before enumeration. Added `KodaXExtensionAPI`
      `path:read` hook (`{ sessionId?, path, kind: 'file' | 'directory' }`,
      zero-allocation sync fast-path, `10s` async timeout, fail-closed) enforced
      before directory expansion and file admission across `glob`, `grep`,
      `read`, and `ctx.assertReadablePath`.
    - Bash overflow spillover now normalizes Windows GBK output to UTF-8
      (matching inline decoding), exports `readBashCaptureArtifact(artifactPath)`
      from `@kodax-ai/coding` / `@kodax-ai/kodax`, and respects
      `KODAX_TOOL_OUTPUT_DIR > ctx.configHome > global` in `resolveToolOutputDir`.
    - Skill discovery, loading, and resource reads now reject symlinks and
      Windows NTFS junctions resolving outside the Skill root directory.
  - **Extension `tool:after`, structured metadata, meta-tool policy & `provider.verify` (`FEATURE_329`, protocol rev 4)**:
    - Added fail-closed `tool:after` extension hook (`30s` timeout + immediate
      `abortSignal` cancellation, covering both built-in tools and `host_tool`
      leases with identical `toolCallId` to `tool:before`, rewriting `content`
      and `isError` before canonical history commit and provider send; a
      cancelled tool skips it, and a cancel during it returns the cancelled
      result instead of an extension failure); added
      `targetPath` on `tool:before` for `undo`; threaded minimal
      `StructuredToolResult.metadata` on `bash` (`exitCode`, `interrupted`,
      `hasStderr`, `outputPath?`) and `web_fetch` (`url`, `statusCode?`).
    - Extended `session.policy` with narrow-only `mcpServers`, `skills`, and
      `skillExecution: { dynamicContext?, hooks? }` enforced across MCP/Skill
      catalogs, `mcp_search` cursor validation, `mcp_describe`/`mcp_call`/`mcp_read_resource`/`mcp_get_prompt`,
      `skill`, `run_skill_script`, and explicit `/skill:<name>`. The MCP
      catalog in the system prompt keeps its format and still lists lent Host
      tools under a server policy.
    - Added zero-persistence `provider.verify` RPC (`HOST_NO_RESEND`,
      `plane: 'settings'`, `restricted: { leases: 'trusted' }`), made
      `apiKeyEnv` optional in `provider.custom.upsert`, added `protocol` to
      `provider.list` and local-only `baseUrl`/`apiKeyEnv` via `localResult`,
      and added structured `ViewItem.notice.code` (`output_limit`, `rate_limit`,
      `network`, `provider_declined`, `compaction`).
- Session-level read-only roots (`readOnlyRoots`), temporary session list
  filtering (`includeTemporary`), and ADR-091 top-level state directory
  tightening (`FEATURE_327`, ADR-099, ADR-091 amended, protocol v2 revision 3):
  - `session.settings.update` / `session.settings.get` now accept and return
    `local`-only (`owner`) `readOnlyRoots` (up to 16 existing absolute
    directories, session-local only, never written to global `config.json`),
    with cross-field conflict validation against `writableRoots`,
    `workspaceRoot` and the sandbox temp directory. `write`, `edit`, and `undo` (including symlinks) hard-deny
    targets inside `readOnlyRoots` across all permission modes including
    `full-access`, while `read`/`glob`/`grep` remain allowed. In `plan`,
    `accept-edits`, and `auto`, POSIX and Windows shell sandboxes enforce
    `denyWrite` on `readOnlyRoots` (and grant Windows `allowRead` for external
    read-only directories); `full-access` keeps its existing direct-host `bash`
    semantics.
  - `session.list` adds `includeTemporary?: boolean` (default `false`), hiding
    live `temporary: true` sessions from `session.list`, `host.view`
    (`observeHost`), and cross-session peer lists by default while keeping
    direct per-`sessionId` calls unaffected.
- Side chat left-pane placement (`FEATURE_324` U18). `/side` now renders
  `SideChatPanel` inside the left main pane on fullscreen terminals (keeping
  TopBar and the right Task Panel fixed, matching `SessionListPane`), displays
  the parent Session title, and returns cleanly on `Esc`. Fixed next-step ghost
  suggestion acceptance (`Tab` / `→`) so the cursor lands at the end of the
  inserted text.
- Live Session List pane (`Ctrl+\` / `Ctrl+G`), `lastRun.summary`, and
  cross-session pending badges (`FEATURE_324` U17). Added `lastRun.summary`
  (single-line <=160-char preview of the Run's final assistant reply) to
  `Session` in the v2 Host protocol, `InkClientPlane.observeHost`, and
  `SessionListPane` rendering in the left main pane on fullscreen terminals
  (leaving TopBar and the right Task Panel fixed) or as an overlay in inline
  mode. Excludes side chats and archived Sessions, defaults to the current
  project (`a` toggles all projects), groups into `Needs you` / `Running` /
  `Idle` with relative times, previews on `↑↓`, switches on `Enter`, and
  surfaces same-project pending counts in TopBar, TaskPanel, and the terminal
  title (`· 另有 N 个待处理`). A pending approval can be answered with `1-9`
  only while the preview shows the whole command or plan (up to 8 lines);
  longer ones and multi-select questions open the full card on `Enter`. `r`
  answers another Session's pending question in place and never starts a
  Run there.
- Subagent conversation view (`FEATURE_324` U13). Extended v2 `view.subscribe`
  with `{ kind: 'actor', sessionId, actorPath }` (`ActorView` /
  `LocalActorView`), projecting child actor turns, live progress, outputs,
  errors, and mailbox messages into `ViewItem` streams over `view.patch`. Added
  `client.observeActor`, `InkClientPlane.observeActor`, and the scrollable
  `ActorConversationOverlay` opened with `Enter` on a subagent row in the Task
  Panel or `/tasks` overlay (`↑↓` scroll, `x` stop while running, `Esc` back).
- Right-side Task Panel, narrow/inline summaries, and `backgroundShells`
  lifecycle (`FEATURE_324` U12). In fullscreen terminals >=120 columns, a fixed
  36-column right Task Panel appears once a Session has todos, subagents, or
  background commands (merging `activity.todos`, `actor.tree`, and
  `backgroundShells`); focus cycles `composer ↔ transcript ↔ panel` via `Tab` /
  `Shift+Tab`, supporting `↑↓` select, `Enter` open (scrollable local
  `outputFile` viewer with OSC 8 file link for shells), `x` stop running work,
  `n` new session, and `Esc` return. Terminals <120 columns hide the sidebar and
  surface a compact summary in the TopBar; inline mode shows a 1-line summary
  above the composer; `/tasks` opens the full Task Panel overlay. Todos now
  persist in Session views after Runs finish until overwritten by a new plan,
  and `backgroundShells` retain finished entries (capped at 50 per Session) with
  `status` (`running | done | failed | stopped`), `exitCode`, and `endedAt`.
- Host-generated next-step prompt suggestions (`FEATURE_324` U16). After a
  Run the user started by typing completes cleanly (not wake, schedule, or SDK
  Runs), the Host reuses the last completed root model
  request captured by `prompt-cache-warmer` (same provider, system prompt,
  tools, and message prefix) to request a one-line next prompt with reasoning
  off and a separate `next_step_suggestion` usage purpose, writing
  `suggestion: { text, runId }` onto the v2 Session view. Skips on error,
  interruption, pending interactions, `plan` mode, side/worker/temporary
  Sessions, queued inputs, or low prompt cache hit rate (<50%), and backs off
  after consecutive ignored suggestions (resetting on acceptance). Timeouts
  (15 s) and failures are logged as diagnostics and leave no suggestion. Added
  Host config toggle `nextStepSuggestion` (default `true`), read from the
  Host's config at each Run so `config.update` applies to the next Run. In the
  REPL composer, suggestions render as
  dim ghost text; `Tab` or `→` fills the buffer, empty `Enter` does not submit,
  and typing or switching Sessions clears it.
- Host-generated Session titles, `titleSource`, `session.rename`, and `/rename`
  (`FEATURE_324` U14). After the first user input on a non-side, non-worker
  Session, the Host generates a concise title in parallel (preferring
  `fastProvider`/`fastModel` or `KODAX_FAST_PROVIDER`/`KODAX_FAST_MODEL`,
  otherwise the current model with reasoning off), sanitizes and caps it at 80
  characters (TopBar truncates at 40 display columns), and writes it via CAS
  only while `titleSource` is still `first_input`. Timeouts (20 s) and failures
  are logged as diagnostics and keep the first-input title. Added
  `Session.titleSource` (`first_input | generated | custom`), v2
  `session.rename` (`{ sessionId, title? }`, manual or regenerated as
  `custom`; a regenerated title never overwrites a title the user typed while
  it was generating), `InkClientPlane.renameSession`, and REPL
  `/rename [new title]` (without a connected Host it reports that the title
  was not changed).
- Rolling visual slot retention for multimodal tool results (`FEATURE_325`,
  ADR-098). `KodaXToolResultImageItem` now accepts optional
  `retention: { slot, keepLatest, evictAt?, label? }` and `observationId`.
  In-process tools returning slotted external-path images are auto-pinned into
  Session `.media/` as `VisualObservation` records; pre-request projection
  (`foldRollingSlotImages`) folds older frames per slot using a cache-friendly
  hysteresis high-water mark by default (`evictAt: keepLatest` for strict
  sliding window) while preserving canonical Session history and `visual_inspect`
  lookback.
- Run-level pause/resume and first-class `handoff` interactions (`FEATURE_326`,
  ADR-098, protocol v2 revision 3). Added `run.pause` and `run.resume` for
  active human takeover at atomic tool boundaries, plus `kind: 'handoff'` on
  `interaction.list` / `interaction.respond` triggered by either
  `StructuredToolResult.handoff` or `tool:before` returning
  `{ decision: 'handoff', ... }` (precedence `block > handoff > ask > allow`,
  zero replay). Suspended Runs pause `maxDurationMs` countdown, survive Host
  cold restarts with rehydrated `handoff` interactions, and accept human notes
  plus `attachments` (`BlobAttachment`) / `localAttachments` (local `owner`
  only).
- Goals for work outside the Session. Extension hook `goal:before-continue`
  ends a Run instead of letting an `active` goal continue it, as while work
  the model handed to other Sessions is open; the goal goes on in the next
  Run. `session.goal.create` works on a Session with no conversation yet, and
  its first Run pursues the goal. `session.goal.resume` takes `tokenBudget`,
  which also takes up a `budget_limited` goal. `session.goal.charge` adds
  tokens spent elsewhere to the goal, also while the Session runs. To hold
  completion while work is open, use `tool:before` on `update_goal`.
- A thinking item carries `endedAt`, when the thinking ended: v1
  `ClientViewItem.endedAt` next to `timestamp`, v2 view item `endedAt` next to
  `at`. With the start time, a client can show how long the model thought.
  Thinking rebuilt from the conversation after a Host restart has none.
- `createKodaXHost({ extensions })` takes extensions as functions, each the
  shape an extension file exports as its default, so a hook can use the app's
  own state. They survive `extension.reload`. Extension `tool:before` is
  the v2 tool policy that replaces `beforeToolExecute`. Its context now has
  `sessionId`, the Session the user started, also for calls its child Agents
  make. See "Your own tool policy" in `public_docs/sdk/host-client.md`.
- A host tool's `lease.complete` result takes `isError: true`, so the model
  sees the call as failed.

- A Session can start a turn by itself (ADR-096). A background command that
  ends, a child Agent or Workflow that reports, a monitor that prints lines, a
  schedule that fires, or a message from another Session wakes it. Twenty
  automatic turns in a row hold the rest until you type. The v2 Session view
  shows `wake` (how many are waiting and why) and `backgroundShells`.
- `bash` takes `monitor: true`: each line the command prints reaches the
  model, also after the turn. The new `background_shells` tool lists and
  stops background commands.
- The `schedule` and `schedules` tools, and v2 `schedule.create`,
  `schedule.list` and `schedule.delete`: a five-field cron or a one-time
  delay that starts a turn of the Session. Schedules fire while a Host runs;
  one missed while it was down fires once when it starts.
- The `list_sessions` and `send_session_message` tools: one Session can send
  another a message, which starts a turn there or joins the running one.
- v2 `session.background.stop` stops one background command, or all
  background work of a Session. The REPL has `/bg`, and `/exit` asks whether
  to keep background work running in a daemon Host or stop it. Archiving a
  Session stops its background work.
- An app can run a Host of its own, serving a data root only that app uses
  (ADR-094). `createKodaXHost({ home })` from `/runtime` runs it in the app's
  process, and `host.connect()` returns the same v2 client as the other
  entries, as the owner, without a token. `spawnKodaXHostClient({ home })`
  from `/client` runs it in a child process instead and talks to it over
  stdin and stdout. Such a Host opens no socket, writes no token and serves no
  A2A or network. While it runs, any other Host, CLI or app that tries to
  serve that data root fails at once and names the app holding it. Apps not
  written in Node can run `kodax host serve --stdio`, which speaks protocol v2
  with one JSON frame per line. See "A Host of your own" in
  `public_docs/sdk/host-client.md`.
- Protocol v2 is at revision 2. `initialize` takes `purpose: "startup"`, for
  a launcher checking that the Host it started is ready, and
  `lifecycle: "persistent"`, with which an owner client keeps the Host running
  after its clients leave. Its result reports the Host's `lifecycle` and
  `retention`. Revision 1 clients are unaffected.
- Protocol v2 clients can start a child Agent on an external Agent. The new
  `actor.agents` lists the external Agents a Session can use, including the
  ones that cannot take work now with the reasons why. `actor.spawn` takes
  `agent: { id, readOnly?, ifRevision? }`. The Host checks the Agent before the
  child starts, and refuses with `not_found`, `conflict` (`revision_mismatch`),
  `invalid_state` or `unavailable` (`agent_busy` for an Agent at its limit of
  tasks). The executor plane now reports such an Agent as `busy` instead of
  `unavailable`. The owner reads `agentId`, `readOnly`,
  `protocol` and `expectedConfigurationRevision` in the turn's `metadata`.
  These replace the v1 `agents.listDispatchable`, `agents.preflight` and
  `kind: 'external'` spawns. The check runs as the same actor the task does,
  which is `externalAgents.defaultContext` when it is set
  (`runtime.agents.sessionContext`).
- Protocol v2 `onView` observers get a second argument, `{ epoch, reset }`.
  `reset` is true when the view moved to another epoch (the Host restarted,
  or the Session was rewound or moved to another branch), so a client knows
  when to drop the items it kept from earlier views. The client guide now
  says what an item leaving the view means: a `settled` one slid out of the
  150-item window and `history.read` still returns it under the same id; a
  `live` one was discarded.
- A person connected to a Host over the network (`user`) can change their own
  settings: the saved configuration, MCP servers, the providers they add, and
  extension reloads. `server.userLocks` in `host.json` keeps chosen items
  fixed. Paths on the Host, the Host's own keys and external Agent
  registrations stay with the owner, and MCP secret values read back as
  `[redacted]`.
- The Host uses a provider key saved in the `auth.json` of its own config
  home when its environment holds none; environment keys still come first.
  Protocol v2 `provider.key.get`, `provider.key.set` and
  `provider.key.remove` save or delete such a key and never send it back. A
  network `user` may call them unless `providers` is locked.
- Protocol v2 tool items in the session view and in `history.read` carry
  `tool.change`: the diff a file tool made, in the shape of the approval
  `diff`. The file path is relative to the Host workspace.
- Protocol v2 `workspace.list`, `workspace.read` and `workspace.gitDiff` let
  a client browse the Host workspace, read a file in chunks and see what git
  sees changed in a project. They only read. Files that hold secrets, such as
  `.env` and anything under `.ssh`, are refused and left out of listings and
  diffs.
- Protocol v2 `view.subscribe` with target `{kind: 'host'}` keeps a
  client's copy of the Host document: the newest 50 Sessions that are not
  archived, the Runs that have not ended, what any Session waits for a person
  to answer. The Host reads it again when one of those may have changed, at
  most once a second, and sends only what differs. `KodaXHostClient.observeHost` follows
  it across reconnects, and the connection state reads
  `{state: 'connected', draining: true}` while the Host is stopping.
  `@kodax-ai/kodax/client` also exports `HostErrorCode`.
- `@kodax-ai/kodax/artifacts/client` adds
  `createKodaXArtifactHostPort(client, sessionId)`, the Artifact SDK port for
  a protocol v2 Host client. It claims the one tool item of its own Run and
  reads the PNG by that item's blob, refusing bytes whose hash differs from
  what the tool reported. The v1 `createKodaXArtifactPort` goes away with the
  v1 client in v0.7.100.
- A client reaches a Host over plain HTTP where a proxy or firewall lets no
  WebSocket through: `connectKodaXHost` tries the WebSocket first, falls back
  to a server-sent event stream with POSTed messages on the same port, and
  tries HTTP first on the next connection once it was what worked.
- A Host that listens on the network can serve A2A on the same port, at
  `/a2a`: `kodax a2a expose --auth host --public-base-url <url>`. Callers
  bring the JWTs v2 clients use, checked against the same `owner` and
  `services`, and A2A tasks belong to whom the token stands for on v2.
- Protocol v2 `host.get` reports `host.build`: where the Host was loaded from
  (`origin`) and a hash of its code (`fingerprint`). Two Hosts of the same
  version differ there when one is a newer build.
- `kodax host` manages the Host, which `kodax daemon` did. `kodax daemon` still
  works, prints that it was renamed, and is removed in 0.7.100.
- `kodax host logs --follow` keeps printing new log lines until Ctrl+C, across
  a log rotation.
- `kodax doctor` reports the Host of the home and its health.
- `kodax sessions` lists the resumable sessions of the project (`--json` for
  scripts) and has `delete <id>`, `delete-all`, `cleanup-acp [--apply]` and
  `dedupe`. `kodax -s list|delete|delete-all|cleanup-acp` still works, says
  where the operation moved, and is removed in 0.7.100.
- `kodax -h` lists every command and option from the command definitions, and
  `kodax -h <command>` shows the help of any command, including `auth`, `mcp`
  and the other groups that load on first use. `kodax completion bash|zsh|fish`
  completes every command, subcommand and option, and the values of options
  with a fixed set, such as `--provider`, `--effort` and `--permission-mode`.
- v2 `initialize` takes `purpose: 'probe'`. A probe connection may call only
  `ping`, `host.get` and `host.preflight`, is not listed among the clients,
  and does not keep an idle Host running. `kodax host status` reads the Host
  this way.
- v2 `session.create` takes `temporary`: the Host deletes the Session when its
  Run ends, also when no client is attached any more.
- A v2 client can manage the notes the agent keeps, from any role: list them
  with candidates the agent proposed, read one, write one, change one at the
  revision it read, approve a candidate, and forget one
  (`memory.list/get/create/update/approve/forget`). These are the notes the
  Runs in that project read. A web client built on the SDK can manage memory
  without the local-only v1 methods.
- `@kodax-ai/kodax/client` now exports a v2 Host protocol client.
  `ensureKodaXHostClient` starts the Host of a home when none runs, connects
  over v2, and starts the Host again if it dies. `call` takes typed params and
  returns typed results for every query and command. `observeSession` delivers
  the whole Session view as it changes. Calls whose link drops are sent again
  with the same `requestId`, and a command sent again answers with the state
  it left instead of a conflict. A command that is not safe to repeat, such as
  `host.stop` or `interaction.respond`, is not sent again: the caller gets
  `unknown_outcome` and reads what happened. `session.branch.select` now
  takes `ifActiveEntryId`. A finished Run's `outcome` carries its final
  text (up to 64,000 characters), `signal`, `limitReached` and the tokens it
  used, and keeps them across a Host restart. Runs that a dead Host left in `recovering` are
  continued once on the new Host. `createKodaXHostClient` takes any connection
  opener; `createRequestId` makes command ids. The v1 product Client is
  unchanged.
- A trusted v2 client (owner or service) can lend a Run its provider key
  without the Host storing it. Register a credential lease with
  `lease.register`, pass `leases: {credential}` to the commands that call a
  model, and answer the Host through `answerLeaseRequests`. A lease survives a
  reconnect of the same `instanceId` and `instanceSecret` to the same Host.
- A v2 client can start a child Agent with `actor.spawn` and give one a new
  objective with `actor.followup`. A new turn runs on the key its Session
  binds; in a Session that binds none, on the key the client lends, else the
  Host's own. A repeat of the same request starts nothing more.
- `ensureKodaXHostClient` takes `exitWhenIdle`: a Host it starts stops about
  30 seconds after its last client leaves, unless it still has work. It also
  takes `recoveryLeases`, which gives the leases for a Run it continues on a
  new Host, so a Run on a lent key does not fail for want of it. It also
  takes `userInputTimeoutMs`, which `ensureKodaXClient` took: how long a
  question to the person waits on a Host it starts.
- v2 Session view items can carry `notice: {kind}` (`retry`, `compaction`)
  so a client can pick how to show them. `session.create` takes `draft`.
- v2 Session view and history items carry `task: {source, status, taskId,
  runId, title}` on the report of a child Agent or a workflow, as v1's
  `taskResult` did. The report is the item's `text`.
- v2 `session.create` takes `mcpServers`: MCP servers for that Session alone,
  configured as for `mcp.server.upsert`. Only the owner may pass them, since a
  stdio server is a command on the Host.
- KodaX keeps the provider's prompt cache warm, after pi's cache warmer. When
  no new model request goes out before the cache entry would expire, it resends
  the last one with a one-token output cap. This happens only where the catalog
  declares the cache lifetime (the direct Anthropic API, five minutes), and only
  when a refresh is expected to save at least five cents: always worth it while
  a Run is active, worth a 15% chance of reuse after the Run ends. Warming stops
  60 minutes after the last real request during a Run and 30 minutes after it
  once the Run ended. Models whose thinking budget follows the output cap are
  not warmed. The new `cacheWarming` setting (`off`, `run`, `idle`, default
  `idle`) is a config key, env `KODAX_CACHE_WARMING`, an SDK option and a v2
  `config` key; the prompt-cache off switch turns warming off. Session
  statistics list each resend as a request with purpose `cache_refresh`.

### Changed

- `script_exec` tool guidance (`script.description`) now states the context
  lifecycle consequence of `return` and `text()` in one sentence so models
  shape/filter leaf outputs in JS and return only what the next step needs
  without over-summarizing code review/edit reads (validated across 7 models:
  4 weak/floor + 3 strong, 96 blind pairs).
- Lent `host_tool` discovery now goes uniformly through `tool_search`
  (`FEATURE_334`, ADR-105). Removed the `Host Capability Provider` directory
  prompt section, stopped listing lent tools in `mcp_search`, and stopped
  exposing `mcp_search` / `mcp_describe` / `mcp_call` on lent-only Runs with no
  real MCP servers bound.
- In Auto mode, the reviewer model now judges a lent `host_tool` that
  changes something (`idempotent` or `non_idempotent`), an extension tool
  that declares no `sideEffect`, a constructed-runtime tool and
  `visual_act`. They were treated as session-internal and allowed without
  review. They now count as changes outside the session (`mutates-network`),
  and the reviewer sees a lent tool's own projection (Issue 473).
- The REPL's two ways into the conversation now have distinct names and the
  same keys. Tab is "select message" and acts on one message; Ctrl+O is the
  "detail view" for reading and searching everything. In both, ↑↓ or j/k
  move between messages, PgUp/PgDn scroll, Enter or Space expands, c/f/r
  copy, fork and rewind, and Esc goes back one level. In the
  detail view, j/k used to scroll and ←/→ selected; ←/→ still select there.
- The autocomplete list shows one row per suggestion: the name in bold, the
  description dim and cut to the width, and the kind at the right when the
  list mixes kinds. The selected row sits on the band with a `❯` marker, and
  a key hint and the position in the list end it. Its height follows the room
  left, and narrow terminals no longer overlap Chinese descriptions. Its
  icons were emoji whose width varied by terminal; suggestions no longer
  carry one. A click on a suggestion accepts it.
- The REPL follows one set of key, mouse and visual rules (FEATURE_333):
  - Ctrl+C clears the input, then stops a Run. Idle with an empty input, it
    asks to be pressed again and exits only on that second press; any other
    key cancels.
  - Shift+Tab cycles the permission mode wherever focus is; it no longer
    moves focus backwards. Tab moves focus forward: composer, messages, task
    panel.
  - Esc backs out one level: the top overlay, then the selection or search,
    then focus back to the composer. Two presses stop a Run only while the
    composer has focus. In a side chat, Esc first stops its Run, then goes
    back.
  - On an `Edited` line, Space lists each file's changes and Enter opens the
    full-screen diff. `d` no longer opens it.
  - Every list and overlay, the Session List included, uses the same keys:
    ↑↓ or j/k move, PgUp/PgDn page, g/G or Home/End jump to the ends, `q` or
    Esc close. The mouse wheel scrolls in them too.
  - The composer has Home/End and word jumps (Alt+←→, Ctrl+←→). Question-card
    custom answers, Session List replies, search and deny reasons use the
    composer's text editing, so pasted and IME text arrives whole and the
    arrow keys move the cursor.
  - The mouse targets the pane under the pointer: a click on the task panel
    no longer selects the message on the same row, and the wheel scrolls the
    pane it is over. Task-panel entries, `Sessions ›`, `+ New`, card options,
    keys on the hint line, `Back to live` and file names on an `Edited` line
    are clickable; a click moves focus there and presses Enter. A wheel turn
    with a modifier key is no longer read as a click.
  - Key hints appear only on the line under the composer, generated from the
    shortcut registry so every key it names works. It follows the state:
    queued messages, search, Esc or Ctrl+C pressed once, an open overlay.
    Cards and overlays no longer print their own hint line. The `?` page is
    an overlay with the keys of the current mode grouped by where they work.
  - Ctrl+R opens the Session List. The resume picker, the detail view's
    footer and search, and system notices (now a `◆` line, without emoji)
    match the rest of the interface.
  - Blue marks only what has focus: the composer border, the `❯` selection
    marker and a card that needs an answer. A selected row sits on the band
    with `❯`; its text keeps its colour. Links are underlined body text.
    Each symbol keeps one meaning (`❯` input and selection, `›` expandable,
    `◆` a finished event, `●` in progress, `✓` success, `✗` failure), the
    prompt is `❯` everywhere, and paths show with `/`.
  - Overlays share one frame: a `◆ Title · object` line, a rule, and a
    scrollbar when the content is longer than the pane. Inline sessions open
    the Session List and task overlay in the alternate screen.
  - A growing answer ends in a `▌` cursor. A finished tool group, a queued
    message taken by the Run, and a pressed-once Esc or Ctrl+C show for one
    beat on the band. Away from the bottom, the pill reads
    `Back to live · N new lines`. The new `reduceMotion` setting slows the
    spinner to one beat a second and stops the one-beat bands; the cursor,
    elapsed time and counters still move.
  - Inline mode no longer prints the todo strip under the activity line or
    `No messages yet` under the welcome logo, and shows the hint line from
    the start. A window resize no longer loses or repeats history.

- ADR-091 protection for KodaX's seven own top-level state directories
  (`runtime`, `processes`, `learned`, `integrations`, `sandbox-runtime`,
  `mcp-tokens`, `mcp-clients`) now matches only the first path segment under
  `KODAX_HOME` (`FEATURE_327`, ADR-091 amended), avoiding false positives on
  nested user subtrees such as `<KODAX_HOME>/wikis/<id>/wiki/runtime/`. Generic
  external credential/tool directories and sensitive filenames remain protected
  at every depth.
- The REPL transcript has a new look (FEATURE_324):
  - Your message sits on a shaded band with its time at the right; an answer
    has no header line.
  - Answers render markdown: bold, inline code, lists, headings, fenced code
    and links. Links are clickable in terminals that support OSC 8.
  - Adjacent tool calls fold into one line each: `Explored` for reads and
    searches, `Edited` with line totals, `Ran` for commands. A failed
    command shows its last lines. Expand a line to see files, diffs and
    output. Paths show relative to the working directory, and raw tool
    arguments are no longer printed.
  - Thinking shows as one `Thought for 2.1s` line.
  - The status bar is gone. The composer is a rounded box whose bottom
    border shows the model, effort and permission mode. A line under it
    lists the keys that work now: send, transcript and shortcuts when idle;
    queue, mode, stop and transcript during a Run. Fullscreen has a top bar
    with the Session title, the working directory and the context used out
    of the window; the inline screen shows that count at the end of the key
    line. From 80% of the auto-compaction trigger, a note above the composer
    counts down to it. The `?` page names the provider and Session id, and
    `/status` shows the rest.
  - During a Run, one line above the composer shows the current step and
    how long it has taken. At its right are the Run's time and received
    tokens, after the round and work budget for a managed Run. It replaces
    the `[AMA Worker]` row and the `[Tools]` header. A running command
    shows its last lines under that line. Queued follow-ups list one per
    line above the composer. Notices such as compaction and retries are a
    dim `◆` line in the transcript, and a sandbox notice leads the key
    line. A Run ends with `Worked for 4m 02s · model · ↓41k`, plus
    `interrupted` when it was stopped.
  - Questions, permission approvals, plan approvals (`exit_plan_mode`),
    AMA work-budget extensions and input prompts now share one blue-bordered
    interaction card that replaces the composer instead of stacking under it.
    Multi-question prompts show one tab per question and a final `Submit`
    review tab (`←`/`→` and `Tab`/`Shift+Tab` switch tabs); options are
    numbered `1`–`9` for direct pick with bold labels, dim descriptions,
    optional `(Recommended)` marks and `z` for inline custom input.
    Permission cards also support denying with an optional reason. In the
    transcript, `ask_user_question` renders as a single `◆ Ask N questions`
    line instead of raw JSON arguments.
  - Shortcuts and focus: the shortcuts registry now supports key-sequence
    bindings in its data shape (with length-1 bindings active today) and adds
    `Ctrl+\` / `Ctrl+G` (sessions), `Ctrl+N` (new session), `Ctrl+R` (resume),
    `Ctrl+Q` (quit), and `Ctrl+Enter` / `Alt+Enter` (steer while running,
    showing `Alt+Enter` over SSH/tmux/legacy terminals), while keeping
    `Ctrl+W`, `Ctrl+E`, `Ctrl+T` and `Shift+Tab` intact. In fullscreen mode,
    `Tab` moves focus from the composer to the transcript (dimming the
    composer border), where `↑`/`↓` select rows, `Space` expands/collapses
    digests, `c` copies, `f` forks at the end of the selected row's turn,
    `r` rewinds to it after a confirmation, and `Esc` returns to the
    composer; mouse single-click focuses and toggles the clicked digest row.
  - Fullscreen diff viewer: `Enter` on an `Edited` digest, or a click on one
    of its file names, opens a fullscreen diff view
    with red/green lines, subtle background tints, line-number gutters,
    multi-file tabs (`←`/`→`, `Tab`, `1`–`9`), an all-files view (`a`), smooth
    scrolling (`↑`/`↓`, `PgUp`/`PgDn`, `Home`/`End`), and `Esc`/`q` to return.
  - Welcome screen, changelog viewer and `/worktree`: fullscreen sessions now
    open on a centered welcome screen with the KODAX pixel-art logo, keyboard-
    navigable actions (`Resume session`, `New worktree`, `Changelog`, `Quit`
    via `↑`/`↓`/`Tab`/`Enter`, without binding `Ctrl+W`), a centered bordered
    composer (`model · mode`) and bottom-right version, hiding the top bar,
    hint line and legacy banner until the first turn. Inline mode commits a
    compact TUI v2 welcome header once into scrollback. Added `/changelog`
    (opens a scrollable overlay reading the current version's section from the
    packaged `CHANGELOG.md`) and `/worktree [name] [base]` (lists sibling git
    worktrees, or creates one and continues there in a new session; the
    previous session stays resumable).
  - Terminal title, OSC 7501 status and out-of-focus notifications: REPL now
    manages the terminal title (`<status> <session> · <project>`) from a single
    controller with control/bidi character sanitization, deduplicated writes,
    local-fullscreen-only braille animation (`!` waiting, `✗` error until next
    input), CSI 22;0t/23;0t title stack push/restore, OSC 7501 capability probe
    (reporting status and hiding title icons when supported), and
    `KODAX_DISABLE_TERMINAL_TITLE=1`. DEC focus reporting (`?1004h`) drives
    out-of-focus desktop notifications (OSC 9 with BEL fallback and tmux
    passthrough), prioritizing approvals with a 6s delay and staying silent when
    focus reporting is unsupported.
  - The colours follow the terminal: a light background gets the light
    palette, 16-colour terminals get greys that stay visible, and
    `NO_COLOR` turns colour off while keeping bold.

- A host tool's description reaches the model whole. It was cut at 200
  characters. In a three-model eval, a rule placed after character 200 was
  followed in 1 of 12 runs when cut and 12 of 12 when whole.
- When the model cannot page a long `web_fetch` result back, because the
  toolset has no `read` or the Host's read policy refuses the saved copy,
  the page is cut to 24 KiB and the model is told to fetch a narrower page
  (ADR-067). Before, the whole page, up to 512 KiB of text, entered the
  context. Other tools still keep their whole result.

- Stop ends only the turn and its foreground work. Background commands,
  child Agents, monitors and schedules keep running, and what they report
  waits for your next input. Exiting the REPL stops its background work after
  a warning; a daemon Host keeps it running and waits for it before idle
  exit.
- Full Access asks only before deleting an important folder (ADR-092,
  narrowed): recursive deletion of the filesystem or a drive root, a top-level
  folder of a drive or of the home directory, the home directory, or the
  project root or an ancestor, and a glob such as `rm *` that selects
  everything in one of them, with or without `-r`. `mkfs`, `dd` to a device,
  fork bombs and deeper deletions outside the project no longer ask.
- Full Access writes `extensions/` and `integrations/` directly without
  asking (ADR-091, amended). Edits and Auto still ask the user, one call at a
  time.
- `minimax-coding` adds `MiniMax-M4` (1M context, always-on thinking,
  262,144-token output ceiling, image input). The default stays
  `MiniMax-M3.1-Flash`. `MiniMax-M3`, `MiniMax-M2.7` and
  `MiniMax-M2.7-highspeed` leave the catalog because M Plan no longer lists
  them; a config that names one must select M4 or M3.1 Flash.
- Interactive `kodax` (Ink and classic), print mode (`-p`), the `-r` lookup
  and `-s list` now run on the Host over the v2 protocol, on one connection.
  `kodax acp` runs on the Host over v2 too. Before `kodax a2a` changes the
  A2A config, it asks each running Host over v2 whether it reloads that
  config. `kodax host start` and `ensureKodaXHostClient` start, check and
  replace the Host over v2 as well. They speak v1 only to stop an idle Host
  from before v2 that this installation started.
- When `ensureKodaXHostClient` cannot start or use the Host, it rejects with
  `unavailable` and a `reason`: `startup_timeout`, `host_busy`,
  `host_too_old`, `client_too_old`, `home_private`, `host_unhealthy`,
  `startup_failed` or `connect_failed`. Before, every such failure was a
  bare `unavailable`. A Host that another installation started before v2 is
  now refused with `host_too_old` and is never replaced.
  - Print mode shows the reply, thinking and tool calls from the Session view.
    `--mode json` no longer writes `iteration.*`, `provider.*`, `retry`,
    `compact.*`, `managed_task.status`, `repo_intelligence.trace`, `turn.*`
    or `scout` events. The `run.result` line keeps its fields.
  - In print mode `--reasoning` and `--thinking` set the effort they stand
    for.
  - `/compact` reports the token counts the Host returns.
  - `/copy` reads the last reply from the Host, in full when it was cut short.
  - `/extensions` lists the loaded extensions and recent failures. The
    commands they add are in `/help`.
  - The status panel reads its counts from the Host.
  - In `kodax acp` the Host picks the id of the Session it runs, so it is not
    the ACP session id. A prompt reports the tokens its Run used, not the
    context snapshot. `--reasoning` and `--thinking` set the effort they stand
    for.
  - In `kodax acp` a tool call names a file only when the Host recorded that
    the tool changed it, or worked out before asking that it would. Paths are
    no longer guessed from a tool's input or a shell command, so `bash` calls
    name no files.
- `kodax -h` lists the everyday commands first and ends with examples. The
  help topics `acp`, `skill`, `sessions`, `project` and `auto` are gone:
  `kodax -h acp`, `-h skill` and `-h sessions` show those commands' help, and
  `project` and `auto` described commands and flags that no longer exist.
  `kodax -h thinking` lists the effort levels the CLI accepts.
- REPL `/help` groups each command under its own category. `/thinking`,
  `/think` and `/t` are aliases of `/reasoning`.
- The KodaX manual the agent reads names `kodax host`, `kodax sessions` and
  `kodax -h <command>`, so the agent answers Host, session and help questions
  with today's commands. `/reasoning` help shows `off` to disable reasoning
  (`none` still works).
- A child Agent a daemon client starts with `agents.spawn` or
  `agents.followup` without lending a key now runs on the Host's own keys, as
  a Run does, instead of failing with `credential_unavailable`. A key the
  client lends or its Session binds still comes first.
- A permission request now waits 30 minutes instead of 5 before it is
  rejected. The model still carries on after a rejection, and
  `permissionTimeoutMs: 0` still turns the timer off. Questions still wait
  until answered.
- Importing `@kodax-ai/kodax/runtime` no longer loads Ink or React.

### Deprecated

- Host protocol v1 is removed in 0.7.100, or in 0.8.0 if that comes first.
  Clients that connect to a Host over v1 (the v1 product Client from
  `@kodax-ai/kodax`, `ensureKodaXRuntime`, and KodaX CLIs or Zed ACP from
  before the v2 release) must move to the v2 client
  (`ensureKodaXHostClient` from `@kodax-ai/kodax/client`) by then.
- The Host now logs this as a warning in its log, once per v1 client
  instance, when the client first asks for product work over v1. Starting,
  probing and stopping a Host over v1 does not warn, so current KodaX
  clients stay quiet.
- Two things kept for clients from before `0.7.97-beta.6` (ADR-075) go
  with v1. A client is still sent to a Host left running in an old slot,
  such as Space's `coder`, until that Host is idle and replaced. The v1 Host
  identity still carries `profile`, always `default`. v2 has neither.

### Removed

- `KODAX_THINKING_COLLAPSE`. The REPL shows thinking as one
  `Thought for 2.1s` line; expand it in the transcript (Ctrl+O, select, V)
  or with show-all.
- The `/auto-denials` REPL command.
- `public_docs/sdk/embedder-guide.md`. Five shorter guides replace it, each
  in English and Chinese: `overview`, `host-client`, `host-platform`,
  `in-process` and `optional-modules`, plus
  `host-protocol-reference.md`, which lists every protocol v2 method and is
  generated from the code. Its v0.7.97 removal table moved to
  `docs/SDK_MIGRATION.md`. The npm package ships all of `public_docs/sdk`.

### Fixed

- **Pre-release reliability & protocol fixes (`Issues #321, #323, #389, #391, #392, #393, #482`)**:
  - Distinguished user-initiated cancellation from runtime shutdown and internal
    aborts (`#321`), aligned non-429 quota/rate-limit error taxonomy (`#323`),
    sanitized lone UTF-16 surrogates in tool output before provider serialization
    (`#389`), added `.mts` / `.cts` file coverage to `code_search` (`#391`),
    preserved compaction prompt placement on the trailing user message (`#482`),
    and resolved remaining pre-release edge cases (`#392`, `#393`).
  - Restored `bindingAvailable` connection-identity tracking on reverse-bridge
    reconnect so stale connection bindings rebind cleanly during input recovery.
  - Preserved `mcp_describe` activation whenever a lent `host_tool` declares
    `outputSchema` (while keeping all `mcp_*` tools hidden when neither MCP nor
    an `outputSchema`-bearing host tool is active).
  - Flushed leaf-appended `extensionRecords` (such as pinned `kodax.visual`
    observations) atomically alongside `kodax.script` `call.settled` in the
    Stage 2 `appendSessionRecords` fast path so Script leaf images survive outer
    cell settlement failures.
  - Propagated `AbortError` directly from `changed_diff` instead of reporting an
    aborted git check as a non-git workspace, and updated the natural eval
    harness for Node 24 (`--permission` + `--test-isolation=none`).
- **Session persistence write/read amplification & commit-phase hardening (`Issue 483`, Stage 1 + Stage 2)**:
  - Eliminated redundant full `main.jsonl` rewrites and `.conversation-cache` rebuilds on hot turns via linear snapshot appends, unchanged-snapshot short-circuiting, locked `appendInputMessage()` admission, lossless `deflate` manifest compression (`CACHE_VERSION = 12`), chained UI delta appends with a 1 MiB fold budget and torn-EOF recovery, unified complete Bloom Filter invariance on compacted `.islands.jsonl` sessions, `saveHostOwnedSnapshot()` single-read persistence, verified read-only `readGoalState()` projection, and commit-phase file-identity conflict guards across all full-write/rename paths (reducing multi-turn Session writes by >96% at 1 MiB and >99.9% on compacted 10–50 MiB sessions with zero full rewrites).
- Prompt cache warming (`FEATURE_316`) hardening across `@kodax-ai/llm`,
  `@kodax-ai/coding`, and `src/sdk-runtime.ts`:
  - Decoupled `stopPromptCacheWarming` (stop idle timer only, preserving
    `lastSessionRequests`) from `cancelPromptCacheWarming` (clear snapshot on
    real prefix invalidation) so unrelated `session.settings.update` patches no
    longer break warm-prefix reuse during `session.compact`.
  - Set OpenAI Responses reasoning models' refresh floor to
    `maxOutputTokensOverride: 16` (avoiding 400 `>= 16` rejections) and tolerate
    `incomplete(max_output_tokens)` on `cache_refresh` calls.
  - Added `MAX_SESSION_WARMERS = 16` LRU cap, per-idle refresh count and
    cumulative spend cap (`spentUsd + warmCost <= avoidedMissCost`), explicit
    exclusion of `nominal` (Coding Plan) and loopback/private local endpoints,
    and `costRateOverrides` passthrough to `getCostRate`.
- Clicking `+ New` in the REPL TaskPanel now dismisses active main-pane
  overlays and guards active interactive cards cleanly.
- Model-level vision checks now pass the active model to custom and
  Anthropic-compatible capability profiles; `read` rejects local image reads
  when the active model does not support image input instead of admitting the
  image; and `session_history_search` / `readSessionHistoryEntry` scope
  strictly to active-branch ancestors across compactions (excluding abandoned
  edit/retry sibling branches).
- `script_exec` preserves `ToolExecution` identity across `beforeToolInvoke`
  hooks via `inheritToolExecution`, preventing duplicate `stats.tools` pairs
  and preserving `tool:after` `isErrorOverride`.
- Script leaf `.text()` / `.json()` overflow errors now print the concrete
  `await read_result(<callId>, 0)` call instead of referencing an unbound
  `result` identifier.
- The Worker prompt now omits the `kodax_manual` guide section whenever
  `kodax_manual` is not offered in the turn's tool list, on both the direct and
  managed runner paths (`FEATURE_334`, ADR-105).
- The stall check no longer reads an observe -> act -> observe loop as a
  stall. Any tool that declares an effect outside the session counts as
  progress, not only KodaX's edit tools (Issue 475).
- The stall sidecar reads the text of a tool result that also carries an
  image; it used to see none of it (Issue 474).
- `kodax` and SDK clients start again on a home with a long history. The
  launcher asked a new Host for `host.get`, which counts every Session and
  Run and took several seconds on such a home. It then took the slow answer
  for a Host from before v2, replaced the Host it had just started three
  times, and failed after about 20 seconds with "Host startup did not
  converge". The v2 handshake now names the Host's `profile` and `build`,
  so the launcher needs no `host.get`, and a Host that completed the v2
  handshake is never taken for a v1 Host.

- The REPL no longer traps the keyboard in the transcript or the shortcut
  list. After a click on the transcript, typing writes into the input box
  and a click outside the transcript returns focus to it. The `?` shortcut
  list closes on Esc or as soon as you type.

- A Session schedule no longer fires late after the machine sleeps or its
  clock moves forward. It fires at most a minute after its time
  (Issue 471).

- A Session whose `policy.tools` leaves out the memory tools no longer uses
  the Host owner's memory. Its prompt has no memory index, and no reflection
  or review runs after its Runs. A2A Runs and their child Agents no longer
  see the owner's note indexes either (Issue 459).

- `kodax -p` without a Session no longer prints an empty or cut reply when
  the reply is long. The Host keeps a temporary Session until no client
  watches it, and print mode waits for the view that shows its Run ended
  (Issue 460).

- A Run on a credential lent by a client no longer leaves a failed sidecar
  request behind it. Note reflection used the lease after the Run ended; it
  now waits for a Run on the Host's own credential (Issue 461).

- The old memory curator no longer runs while note memory is on
  (Issue 462).

- After the user approves a change to a file outside the workspace, an
  approved `undo` of that change now runs. Before, the text transaction
  layer refused it (Issue 463).

- A CLI launch no longer makes the Host write startup progress records to
  `bootstrap.log` when no caller watches them (Issue 465).

- A v2 client now gets `invalid_params` for an input image no codec can
  read, and `unavailable` when Script mode is selected but the Host cannot
  run scripts. Before, both were internal failures (Issues 466, 468).

- When the provider refuses a compaction on a key a client lent, v2 now
  answers `unavailable` with reason `compaction_failed`, as it does on the
  Host's own key. Before, it was an internal failure (Issue 467).

- The Auto reviewer model set in `config.json` (`autoMode.classifierModel`)
  now takes effect. Before, the Host ignored it and the reviewer ran on the
  main model. `KODAX_AUTO_MODE_CLASSIFIER_MODEL` counts only in the Host's
  own environment (Issue 469).

- When an embedder names a tenant's memory identity, the Run's child agents
  now read and write that tenant's notes. Before, they used the machine's
  shared note store (Issue 470).

- On Windows, a sandboxed command could read `auth.json` when the KodaX home
  was inside the workspace or another writable folder, for example with
  KodaX started in your home folder (ADR-091). KodaX resets the file's
  permissions when it next opens it.

- Sandboxed commands could read MCP OAuth tokens and client secrets in
  `mcp-tokens/` and `mcp-clients/` (ADR-091). The sandbox now masks both
  directories, and on Windows KodaX restricts them to your account when it
  starts.

- A sandboxed command could write the note memory when the KodaX home was
  inside the workspace or another writable folder, for example with KodaX
  started in your home folder. The sandbox now masks `notes/` and every
  `projects/<key>/notes/` as it masks the other memory directories
  (Issue 484, ADR-091).

- Stopping an Agent's Run now also stops the Agents it started, and they end
  `interrupted` with it. Before, they kept running and later ended `failed`.

- `/model provider/` completion lists models in catalog order with the
  provider default first and preselected. Before, it sorted them by name
  length, so the shortest name was preselected and the default could sit
  further down the list.
- The `/mode` completion entry, the ACP mode description and the permission
  note in `config.example.jsonc` now say Full Access asks only before
  deleting an important folder. They still described the rc.7 ask.
- An app that excludes `spawn_agent` is no longer told "Delegation is
  unavailable in this run", so the model uses the app's own delegation tools
  (Issue 458). Agent collaboration rules render only with a child-Agent tool,
  and the review-scope lines no longer sit under a `REPO INTELLIGENCE TOOLS`
  heading when no repository tool is offered.
- The `trusted_use` security event now records what a `service` client
  sent: one event per call, with the protocol v2 method and parameter names.
  It used to record the internal calls the Host made for it, so a Session
  created without a policy was logged as using one, one call could log
  several events under internal names, and some trusted methods, such as
  `session.promote`, logged none.
- A client that asked to exit can no longer register a Host Tool lease. It
  already could not register a credential lease. Over protocol v2, sending
  the same `lease.register` again no longer returns the lease either.
- Over protocol v2, a Run the provider rejects because of the Session's history
  now reports `outcome.failure.historyRejected`, so the REPL offers `/recover`
  as it does over v1 (Issues 449, 450).
- Automatic memory writes from the episode reviewer are no longer rejected
  when the model names its evidence as the record to update (Issue 446),
  and one badly formed memory key no longer throws away the whole review
  (Issue 447).
- Reflection no longer loses a session's lessons: after a compaction, when
  the session ends before the next pass, or on an exit or crash. Evidence
  owed a pass is saved first and reflected later. A rewrite can no longer
  replace a long note it saw only part of.
- A multi-line `edit` or `multi_edit` on a CRLF file no longer joins the next
  line onto the end of the replacement (Issue 444). The same happened on LF
  files when the anchor differed only in whitespace.
- An SDK or Host Run that sets no reasoning no longer fails on a model that
  always thinks, such as `kimi-code` / `k3.1-pro` (Issue 445). The model now
  uses its default effort. Models that can turn thinking off still run with
  it off.
- In a protocol v2 Session view, a running Run's earlier answers were
  `live` until the Run ended, so a long Run's text slid out of the window
  looking discarded. Only the answer the Run is writing is `live` now.
- A Host run in the foreground with `kodax host serve --home <dir>` or
  `kodax a2a serve --home <dir>` keeps its memory, Skills, MCP servers and
  other data in `<dir>/.kodax`, beside its settings and Sessions. It used to
  keep them in `~/.kodax` (or `KODAX_HOME`), so Hosts served for different
  homes on one machine shared them. A Host whose process still reads another
  root refuses to start and names the `KODAX_HOME` to set.

- `kodax host restart` starts the Host when none is running, or when the
  state file names a process that is gone. It used to fail and start nothing.

- A Host removes an uploaded blob nobody used for a day, as it does an upload
  nobody finished. A Session keeps its own copy of an image submitted with it.
- A Session read back with `session.get`, or created again by the same
  request, says when it was created, as `session.create` and `session.list` do.
- An `interaction.respond` sent again with the same `requestId` and answer
  now gets the status it got the first time, so the SDK sends it again after a
  lost reply. Another answer under that `requestId` fails with `conflict`.
- `command.list` on v2 lists only the commands `command.execute` runs:
  prompt and extension commands a person may start. The REPL's own commands,
  which the Host could not run, are no longer among them.
- A v2 service connection is no longer offered `interaction.respond`, which it
  may not call. Calling it now gets `method_not_found`.
- A workflow's finished event now arrives after its run has settled, so a
  client that reads the run on that event sees it ended.
- A Run's result reports the tokens it used again. Root Runs have taken the
  managed path since the unified prompt chain, and that path left `usage` out.
- A child Agent turn a client starts is held to the tools and time limit of
  its Session and to the tools of the Host, as a Run is.
- An `internal` error no longer shows a v2 client the Host's own message, which
  could name local paths. The client gets an `incidentId` instead, in the
  error data and its message, and the Host log records the same id with the
  original error, the method, the request id and the connection's subject.
  `view.closed` for an internal failure carries it too.
- A short provider API key (such as `1` or `a`) no longer splits a streamed
  reply into one message per token. Credential redaction in the session view
  rewrote generated ids that happened to contain the key, so every delta
  started a new item and the uncommitted prefixes stayed in history. The
  session view now redacts content only and keeps item, output, input, run,
  request and tool-call ids intact.
- A KodaX start that finds a Host from before protocol v2 holding the home
  fails with `host_too_old`, as the launcher does, and names that Host's
  version. It used to report an identity mismatch or an unhealthy Host, which
  a client may retry. The Host is not stopped (Issue 485).
- A Run is registered after its admission completes and before `run.started`
  is emitted, and a submitted product batch names only registered Runs. Before,
  a client could read a Run whose queue or launch step had not finished
  (Issue 486).
- A Script cell's deadline no longer counts the time the Script worker takes
  to start. A cell with a short `timeoutMs` could time out before its first
  statement ran on a slow machine. A worker that does not start still fails
  within 15 seconds or `timeoutMs`, whichever is longer (Issue 487, ADR-109).
- A queued input that carries a private credential or tool lease is checked
  against the Session policy again when the Host delivers it, as an ordinary
  input is. It used to skip that check, so a policy tightened while the input
  waited did not stop it. A blocked input can still be read and withdrawn
  (Issue 488).
- On Windows, a read-only git command that names a folder with backslashes,
  such as `git --git-dir=C:\repo\.git status`, now inspects that repository.
  An unsafe repository is refused and a clean one runs as a read (Issue 489).

---

## [0.7.97] - 2026-12-09

Stable release of the v0.7.97 line, finalizing the alpha, beta and rc
candidates through rc.11 and three groups of fixes backported from
`KodaX-next-dev` after rc.11: the credential, Skill and state-directory
fixes; the Windows shell, loop circuit-breaking, compaction, Script folding
and runaway-stream hardening; and the prompt-cache stabilization, which
keeps a Session's tool list unchanged, lets compaction reuse the cached
prefix, and adds `baseProvider` and `cacheAffinityKey`. Session-view notices
keep their order, a redundant `kodax daemon serve` loads no extension, and
per-Session MCP servers rebuild in parallel at Host startup. The line delivers the product
Host and client contract simplification (FEATURE_298), the unified Host SDK
of the alpha.12 cutover, the managed Artifact SDK and PPT review loop with
the unified `/artifacts*` entry points inside the main package (FEATURE_301),
independent LLM provider parity (FEATURE_302), proxy and private CA support
(FEATURE_303), the ask result for extension tool policy (FEATURE_304), one
Host per `KODAX_HOME` (FEATURE_305), the data root resolver and copy
(FEATURE_306), the unified prompt chain with SA mode removed (FEATURE_310,
FEATURE_311), RepoIntel phase 0 (FEATURE_317) and temporal artifact evidence
(FEATURE_320). It also carries the KodaX state write tiers and the narrowed
Full Access ask (ADR-091, ADR-092), A2A serving that never holds Host startup
(Issue 457, ADR-093), the work budget and image token estimates (ADR-088,
ADR-089, ADR-090) and Windows native helpers that run in place (ADR-104).
Beyond rc.11 the stable release adds only optional, additive surface: the
`context.allowBackgroundShell` Run option and `cacheAffinityKey` on
`session.create` for SDK hosts, and `baseProvider` on a custom provider. On
the command line,
`kodax execpolicy check` takes `--permission-mode` instead of `--mode`. Open
items remain tracked in `docs/KNOWN_ISSUES.md`: Issues 480 and 481 concern
the new loop circuit breaker, and Issue 482 the summary instruction of
automatic compaction. npm publication remains a manual maintainer
action.

### Added

- `context.allowBackgroundShell?: boolean` on SDK Run options, inherited by
  child agents and kept across generation recovery. A host that sets `false`
  rejects `run_in_background` ("Background shell commands are disabled by
  host policy. Run the command in the foreground instead.") and folds `bash`
  into `script_exec` in Script mode: a direct `bash` call returns an error
  that points to `tools["bash"](input)` in a cell, and the Script pilot's
  `bash` description says "Foreground commands only." Omitted or `true`
  keeps the default behavior.
- `RunawayStreamWatch` aborts a degenerate repetitive stream on one channel
  (`text`, `thinking` or `tool_input`) with `RunawayStreamError` (code
  `RUNAWAY_STREAM`) without triggering stalled-stream retries or
  non-streaming fallback. It trips once the channel has streamed at least
  16,384 characters and its tail repeats: a period of at most 512 characters
  across the last 2,048, or at most four distinct 64-character chunks in the
  last 4,096.
- `RunnerToolObserver.beforeTool` may return `{ block, endRun? }`
  (`RunnerBeforeToolBlock`): the call is blocked with that text as its tool
  result and, with `endRun`, the Runner returns once the batch settles
  (`RunResult.endedByTool`) without another model call. A tool result carries
  `endRun` the same way, including a leaf called inside `script_exec`.
- The stall sidecar may suggest `script_exec`.
- `cacheAffinityKey` on `session.create` (`ClientCreateSessionInput` and the
  daemon schema) and on Run `context`. The Host hashes the key into the
  provider's prompt-cache routing key, so temporary Sessions that belong to
  one group chat or job share a prompt-cache entry instead of one per
  Session. A child Agent gets its own key derived from the same value. A
  temporary Session (`temporary: true`) also sends no Session scratch
  directory in its prompt, which keeps that prefix identical.
- `baseProvider` on a `customProviders` entry and on
  `KodaXCustomProviderConfig`: a second API key for an official endpoint
  inherits the built-in provider's model list, context and output limits,
  reasoning settings, cache capabilities, cost rates and wire details. The
  inheritance applies only when the protocol and the normalized `baseUrl`
  are the official ones; otherwise the entry stays a plain custom provider
  and registration warns.
- `KodaXProviderStreamOptions.messageCacheBreakpoint` (`'last'`, `'none'` or
  a message count) and `SideQueryRequest.cacheRetention`. The
  `@kodax-ai/kodax/coding` entry exports the recorded-request helpers that
  compaction reuse is built on: `recordLastSessionModelRequest`,
  `peekLastSessionModelRequest`, `takeLastSessionModelRequest`,
  `clearLastSessionModelRequest`, `cancelPromptCacheWarming` and the type
  `RecordedSessionModelRequest`.

### Changed

- Hardened Windows shell execution: `powershell` / `pwsh` now invoke commands
  via UTF-16LE Base64 `-EncodedCommand` with UTF-8 output encoding, silenced
  PS 5.1 CLIXML progress noise, PS 5.1 `NativeCommandError` / `$LASTEXITCODE`
  exit handling, and a pre-flight 32K command-line length check that tells
  the model to write a `.ps1` or script file; `cmd.exe` fails closed before
  spawn on raw newlines, heredocs, or multi-line inline interpreter commands,
  which cmd used to truncate silently, often with exit 0 and no output; shell
  default hints follow `shellExecution.shell.kind` in the managed role
  prompt's `## Environment` block and in child agent briefings.
- Added deterministic L1 loop circuit-breaking and `beforeTool -> endRun`
  termination across native and `script_exec` calls: error tool results revoke
  progress boundaries, read-only shell probe detection covers common Windows
  and Unix inspection commands while stripping volatile metadata keys,
  repeated exact calls / period 2–4 alternating cycles / consecutive errors
  enforce hard blocks or run termination without waiting on L2 sidecar
  timeouts, and repeated interventions without progress trip
  `stall_circuit_breaker`. An exact repeat warns at 3 and blocks at 5, an
  alternating cycle warns at 3 rounds and blocks at 5, the same tool failing
  in a row with any arguments warns at 4 and ends the model loop at 8, and
  three interventions in a row without progress end it. The managed Run then
  completes with its last assistant text and no separate signal reason; the
  reason is in the Runner result only (Issue 480). Progress is decided by
  tool name: a tool that an embedder, an extension or a Host lease adds never
  resets the count (Issue 481).
- Bounded compaction tail preservation (`min(clamp(floor(contextWindow * 0.025), 12_000, 25_000), floor(triggerTokens * 0.2))`),
  aligned `POST_COMPACT_TOKEN_BUDGET` to `25_000`, added anti-passive recovery
  guidance after compaction, and fast-tripped the compaction circuit breaker
  on permanent HTTP 401/402/403 and quota errors.
- Routed `canReadPagedContent` through `canReadWithModelTools` with
  Script-aware spill recovery hints: when `read` is exposed only as a Script
  leaf (`pagedContentUsesScriptRead`), a spilled tool result points to
  `tools["read"]` inside `script_exec`.
- The prompt cache stays stable within a Session. The managed Worker's tool
  list is no longer rewritten mid-Session: `worktree_create`,
  `worktree_remove` and `session_history_read` always ride `tool_call` as
  direct contracts, `visual_inspect` and `visual_read_pixels` always stay
  behind `tool_search` (`select:NAME` returns their parameters), and
  `exit_plan_mode` stays listed outside Plan mode, where a call answers that
  it is valid only in Plan mode. The direct Agent path no longer adds an
  unlocked tool's full description to `tools[]` after `tool_search`; the
  search result carries the schema.
- Compaction reuses the cached prefix. The summary request carries the
  tools, system prompt, reasoning setting and prompt-cache key of the
  Session's last root model request, and pins the Anthropic message-level
  cache breakpoint to the messages the provider already cached, so the new
  tail is not written into a throwaway cache entry. Automatic compaction and
  manual `/compact` both do this while the recorded request is from the same
  provider and model and still matches the stored transcript. Without an
  explicit `compaction.reasoning`, the summary request inherits the main
  turn's reasoning setting.
- Side queries (the LLM judge and the blob summarizer) send no message-level
  cache breakpoint. A request whose cache-affinity fields are removed no
  longer carries an empty `metadata` object.
- Under an application persona (`omit`), the Worker prompt carries no
  routing decision summary. The `## Session Environment` block is emitted
  only when the agent has a tool that uses the scratch directory.

### Security

- On Windows, a sandboxed command can no longer read `auth.json` when the
  KodaX home lies inside a writable root (ADR-091). Credential files are no
  longer registered as Windows deny-write roots; their own owner-only DACL
  blocks both reads and writes.
- Sandboxed commands can no longer read MCP OAuth tokens and client secrets
  (`mcp-tokens/`, `mcp-clients/`). POSIX sandboxes deny reads of both
  directories, and Windows applies an owner-only DACL when written and before
  the first sandboxed command.
- Skill loading and `skill` tool execution reject symlinks that escape the
  skill root directory.
- ADR-091 KodaX state-directory matching now checks only top-level directories
  under `KODAX_HOME`, avoiding false positives on nested user subtrees.

### Fixed

- On a CRLF file, line-normalized `edit` and `multi_edit` matches keep the
  trailing line break unless `old_string` ends with one (Issue 444).
- An SDK or Host Run with no reasoning choice no longer sends an explicit
  `effort: 'none'`, so always-thinking models use their default effort instead
  of refusing the first request (Issue 445).
- The governed Memory episode reviewer drops out-of-set `targetRefIds` with a
  warning and canonicalizes unsupported `claimKey` characters instead of
  discarding the whole automatic Memory review (Issues 446, 447).
- `ask_user_question` in the shared Runtime accepts partial multi-question
  answer maps where omitted questions are skipped.
- `kodax execpolicy check` takes `--permission-mode` instead of `--mode`,
  avoiding the option conflict with the root `kodax --mode` output option.
- Saved Runtime configuration reads and writes `extensions` in
  `integrations/extensions.json` once that file exists, matching what the Host
  actually loads.
- Child Agent turns honor the smaller of the Run/Session `maxIter` and the
  child ceiling, and Actor `spawnRoot`/`followupRoot` bind turn environment
  factories even without a credential lease.
- Model-level vision capability checks pass the active model to custom and
  Anthropic-compatible providers, `read` refuses local images when the active
  model does not support image input, and session history retrieval scopes
  search and reads to active-branch ancestors across compactions.
- `script_exec` preserves `ToolExecution` identity across `beforeToolInvoke`
  hooks instead of minting duplicate execution records.
- The Windows sandbox SID probe asks again when a process starts or exits
  while the process list is read, instead of reporting a bad-length error
  from `WTSEnumerateProcessesW`. The same call made one native test fail
  intermittently under process churn.
- A retry, recovery, rate-limit or auto-compact notice stays ahead of the
  thinking and answer of its attempt in the Session view: on commit, during
  live streaming and after a reload, also when a full `replace` retry wipes
  the partial output of a failed attempt. The public `ClientViewItem`
  payload is unchanged; the `beforeOutputId` and `afterOutputId` anchors
  stay inside the Host.
- `kodax daemon serve` loads Host extensions only after it owns the daemon
  slot. A second invocation that found the slot owned already reported
  "already owned" and exited, but had loaded every extension module in its
  own process first.
- `sessions.compact()` and `/compact` reuse the recorded prefix only while
  the Provider lowers `ephemeralSuffix` onto the wire. A runtime-registered
  Provider that does not had received the conversation without the summary
  instruction. Automatic compaction has the same gap (Issue 482, open).
- The Host rebuilds the persisted per-Session MCP servers of all Sessions in
  parallel at startup instead of one Session after another.

### Documentation

- `kodax_manual` describes the stable: the Windows shell rules, the
  background-shell host option and the CRLF edit in the tools topic, the loop
  circuit breaker in the agents topic, the bounded compaction tail,
  `kodax execpolicy check --permission-mode`, Skill symlinks, the top-level
  state-directory rule, unreadable MCP credentials and `RUNAWAY_STREAM`.
- `kodax_manual` also covers the prompt-cache work and the Host-startup
  fixes: the unchanged tool list and `tool_search("select:NAME")` in the
  tools topic, the cached-prefix reuse of compaction, `baseProvider`,
  `cacheAffinityKey` in the sdk topic, extension loading after daemon
  ownership and the parallel MCP rebuild.
- `docs/release.md` records the v0.7.97 preparation and its validation.
## [0.7.97-rc.11] - 2026-12-07

Release candidate 11 of the v0.7.97 line: Windows Host startup no longer
depends on `%LOCALAPPDATA%`, and a native helper failure names its cause
(Issues 476-479, ADR-104). The Host runs its Windows native helpers in
place from the install folder and writes nothing to `%LOCALAPPDATA%` at
startup; only the copy a sandbox account runs stays in
`%LOCALAPPDATA%\KodaXNativeArtifactsV3`, and old `host-only` folders there
are no longer used. A native helper failure carries one of four
non-retryable codes instead of a generic "unavailable" message that lists
every folder searched: `native_artifact_missing`,
`native_artifact_removed_after_provision`,
`native_artifact_provision_access_denied` or
`native_artifact_cache_path_unsupported`. Host startup reports the code as
the `daemon_startup_failed` reason and sandbox setup as its `code`. A
Windows profile moved to another disk with a junction works.
`kodax-windows-sandbox.exe` carries KodaX version information and an
`asInvoker` manifest, and `npm run build:native` fails without them. Every
v0.7.96 stable and v0.7.97-alpha.1 through rc.10 client contract is
retained; the `daemon_startup_failed` reason and the sandbox setup `code`
can now carry the four codes. npm publication remains a manual maintainer
action.

### Changed

- On Windows the Host runs its native helpers in place from the install
  folder and no longer copies them into `%LOCALAPPDATA%` at startup
  (ADR-104, Issue 476). Only the copy a sandbox account runs stays in
  `%LOCALAPPDATA%\KodaXNativeArtifactsV3`. Old `host-only` folders there are
  no longer used.
- `kodax-windows-sandbox.exe` carries version information and an `asInvoker`
  manifest, and `npm run build:native` fails without them (Issue 478).

### Fixed

- A native helper failure on Windows names its cause with a non-retryable
  code instead of a generic "unavailable" message listing every folder
  searched (Issue 477): `native_artifact_missing`,
  `native_artifact_removed_after_provision`,
  `native_artifact_provision_access_denied` or
  `native_artifact_cache_path_unsupported`. Host startup reports it as the
  `daemon_startup_failed` reason, and sandbox setup as its `code`.
- A Windows profile moved to another disk with a junction no longer fails
  native helper provisioning as an unsupported path (Issue 479).

### Documentation

- `kodax_manual` tells a Windows user to exit a running KodaX before an
  update, because the running Host keeps its native helper open, and notes
  that a profile moved with a junction works and how to recognize the
  genuine `kodax-windows-sandbox.exe`.

## [0.7.97-rc.10] - 2026-12-04

Release candidate 10 of the v0.7.97 line: Full Access asks only before
deleting an important folder (ADR-092, narrowed) and writes `extensions/`
and `integrations/` directly (ADR-091, amended), `minimax-coding` adds
`MiniMax-M4`, and the prompt, undo, redaction, Host config and REPL
completion repairs of Issues 458, 463 and 469. Full Access asks before
recursive deletion of the filesystem or a drive root, a top-level folder of
a drive or of the home directory, the home directory, or the project root or
an ancestor, and before a glob such as `rm *` that selects everything in one
of them, with or without `-r`. `mkfs`, `dd` to a device, fork bombs and
deeper deletions outside the project no longer ask. Under Full Access a text
tool write to `extensions/` or `integrations/` runs without a prompt; Edits
and Auto still ask the user, one call at a time. An app that excludes
`spawn_agent` is no longer told that delegation is unavailable, so it uses
its own delegation tools (Issue 458). A short provider API key no longer
splits a streamed reply into one message per token. After the user approves
a change outside the workspace, an approved `undo` of it runs (Issue 463).
The Auto reviewer model set in `config.json` now takes effect (Issue 469),
and `/model provider/` lists models in catalog order with the provider
default first. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.7 client
contract is retained; under Full Access the Runtime and the direct SDK entry
no longer route writes to `extensions/` and `integrations/` to the user. npm
publication remains a manual maintainer action.

## [0.7.97-rc.7] - 2026-11-30

Seventh release candidate of the v0.7.97 line: permission tiers for KodaX
state writes and the Full Access ask before commands nobody can undo
(ADR-091, ADR-092), A2A serving that never holds Host startup (Issue 457,
ADR-093) and the Windows sandbox launch probe repair (Issue 456). Memory and
live Host state refuse text tool writes in every mode. Credentials, config, Exec Policy, the project `.kodax/`,
extensions and integrations need the user, one call at a time. Full Access
asks before recursive deletion of the root, home, the project or anything
outside it, `mkfs`/`format`, `dd` to a device and fork bombs, and the
model is told so. Edits and Plan permission decisions now authorize the
exact text write they admit, and `~` and temp aliases resolve the same way
for the permission check and the file tools. KodaX no longer hangs at
"Initializing Agent connections" when A2A serving cannot start: the Host
starts, the failure is shown with its fix, and serving retries on its own. The
Windows sandbox launch probe starts in the shell's folder, so a per-user
install no longer reports setup required, and text tools write under a Windows
TEMP that uses 8.3 short names. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.6 client contract is retained; the direct SDK
entry now blocks these user-approved writes and commands when no
`beforeToolExecute` hook is set, and Auto stops on a user prompt for the
writes. npm publication remains a manual maintainer action.

### Changed

- Text tool writes to KodaX state fall into three tiers (ADR-091). Memory
  (`memory-scopes/`, `projects/*/memory/`) and live Host state (`runtime/`,
  `processes/`, `sandbox-runtime/`, `learned/`) are refused in every mode,
  and the Memory refusal points to `memory_intent`. Credentials
  (`auth.json`, `mcp-tokens/`, `mcp-clients/`), `config.json`,
  `exec-policy.jsonc`, `extensions/`, `integrations/` and the project
  `.kodax/` need the user. Edits and Auto ask one call at a time and offer
  no grant, and Auto skips its reviewer. Full Access writes them directly
  except `extensions/` and `integrations/`, and Plan refuses. Every other
  path is unchanged.
- Full Access asks before a shell command nobody can undo (ADR-092):
  recursive deletion of the filesystem or drive root, the home directory,
  the project root or an ancestor, or a path outside the project; `mkfs`
  or `format`; `dd` to a device; and fork bombs. The request carries a
  `reason` and no grant suggestions, saved grants do not match it, and the
  answer covers that one call. Routine cleanup such as
  `rm -rf node_modules dist` still runs without a prompt. The coding
  package exports `detectCatastrophicShellCommand`.
- The effective-permissions prompt tells the model that Full Access asks
  before such a command, that it should still run one the task calls for,
  and that a decline is the user's decision. The REPL, ACP and README mode
  descriptions match. In a three-model eval, requests to retry a declined
  deletion fell from 4/9 to 0/9 with no added hesitation on routine
  cleanup.
- The direct SDK entry asks `beforeToolExecute` for these writes and
  commands, and blocks them when no hook is set.

### Fixed

- KodaX no longer hangs at "Initializing Agent connections" when it serves
  A2A Agents (Issue 457, ADR-093). Restart recovery failed each
  interrupted task with two full rewrites of `tasks.json`, so a large
  task file ran past the startup timeout. It now writes once. A2A serving
  no longer decides whether the Host starts: startup waits at most 3
  seconds for it, and a failed outbound reconcile is reported instead of
  failing the Host. A busy port, a locked or unreadable
  task store or a broken Agent binding is shown before the prompt and in
  `/status` with the fix, and serving retries on its own and at once when
  `a2a.json` changes. For a busy port the message names a free port, and
  the user can ask KodaX to change it without a restart.
- Windows sandbox doctor no longer depends on the Host's working folder
  (Issue 456). An app installed per user under `%LOCALAPPDATA%\Programs`
  starts in a folder the sandbox account cannot open, so a ready sandbox
  reported setup required and each setup click asked for UAC again. The
  launch probe now starts in the shell's own folder. When setup ends with
  the sandbox still unable to start a process, the result carries `error`
  and `code: 'launch_probe_failed'`.
- In Edits, a user-approved write outside the project, and writes to
  system temp or auto-writable Agent home paths, no longer fail at the text
  host. Whatever admits the exact call (policy, session grant, host hook or
  user answer) issues a one-call, one-target receipt, as Auto already did.
  The Runtime policy no longer skips the outside-project check when a Run
  has no project root.
- Plan can write its plan doc and system temp: it issues receipts for the
  calls its policy admits.
- `~` and temp aliases (`$TMPDIR`, `%TEMP%`, ...) resolve once for both the
  permission check and the file tools, so an approved `~/x` no longer lands
  in `<cwd>/~/x`. The coding package exports the resolver as
  `resolveToolTargetPath`.
- On Windows, text tools can write under a TEMP that uses 8.3 short names
  (`C:\Users\RUNNER~1\...`). The resolver replaces each short component of
  an existing entry that is not a link with its long name. The trusted text
  host still refuses short components, because they can alias protected
  names.

---

## [0.7.97-rc.6] - 2026-11-29

Sixth release candidate of the v0.7.97 line: the work budget, image token
estimates, oversized daemon frames and Script call records (Issues 451-454,
ADR-088, ADR-089, ADR-090). The AMA work budget counts model turns of the
Run and its sub-agents instead of tool calls, 500 by default, asked at 450,
and Stop on the dialog ends the Run; a Run without `askUser` extends the
budget silently. Image token estimates follow the size sent and the model's
pixel cap, `ceil(min(width × height, cap) / 750)`, so a large screenshot
compacts on the step that adds it and the compaction notice shows both
sizes. A Runtime Run result leaves out the saved Session state, and a
daemon response over the 8 MiB frame limit fails only its own request with
`response_too_large` instead of making the client reconnect in a loop.
Script call records keep a size and hash in place of an inline base64 data
URL. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.5 client contract
is retained; Runtime Run results drop `runtimeSessionSnapshot`, which the
Host has already saved to the Session, and the public `degradedContinue`
field is deprecated. npm publication remains a manual maintainer action.

### Fixed

- The AMA work budget counts model turns of the Run and its sub-agents
  (Issue 451, ADR-088). It is 500 turns by default; the user is asked at
  450, and each approval adds 500. Tool calls and Script leaf calls no
  longer count, so a tool-heavy Run no longer asks near turn 50. Stop on
  the dialog ends the Run with its transcript. A Run without `askUser`
  extends the budget silently instead of failing its sub-agents or Script
  cells. `managedTask.globalWorkBudget` and `managedTask.budgetUsage` use
  the same unit.
- Image token estimates follow the size sent and the model's pixel cap
  (Issue 452, ADR-090): `ceil(min(width × height, cap) / 750)`. GLM models
  declare a 6.1 MP cap, other models use 1.15 MP, and an image of unknown
  size still counts 1500. Custom provider models can set `imagePixelCap`.
  GLM sessions with large screenshots compact on the step that adds them,
  and small images no longer inflate the estimate. The compaction notice
  shows both sizes: "Context auto-compacted (was ~413k tokens, now ~119k)".
- A Run result no longer carries the saved Session state, and an oversized
  daemon frame fails only that frame (Issue 453, ADR-089). `runs.await` and
  a Run handle's `result` leave out `runtimeSessionSnapshot`, which the Host
  has already saved to the Session; a direct `runKodaX` still returns it. A
  response over the 8 MiB frame limit fails its own request with
  `response_too_large` and `data: { method, bytes, limit, fields }`. An
  oversized `session.view` becomes `status: interrupted`, and another
  subscription notification becomes `subscription.error`. The connection
  and its other requests stay up; before, the client dropped the connection
  and reconnected in a loop.
- Script call records keep a size and hash in place of an inline base64
  data URL (Issue 454): `[omitted image/jpeg;base64: <bytes> bytes, sha256
  <hex>]`. The tool still receives the whole image, so a script that makes
  32 images no longer writes several MiB of records. `script_read` returns
  the placeholder for such an argument.

---

## [0.7.97-rc.5] - 2026-11-28

Fifth release candidate of the v0.7.97 line: request image limits and
session recovery for a rejected history (Issues 449, 450, ADR-087). An
image larger than the provider's pixel limit no longer blocks every later
request of a session: requests scale images over 8000 px on a side while
the transcript and the file keep the original, and when a provider rejects
a request the images that model never accepted are retried at 2000 px and
then omitted with the provider's reason, without a model call. When the
same 400, 413 or 422 from the same provider and model ends two Runs of a
session in a row, the REPL suggests `/recover` and the Host reports
`failureDetail.historyRejected: true`; nothing changes automatically. The
CLI bundle ceiling is now a regression tripwire of the largest release CLI
build plus 64 KiB, 5 MiB + 9 KiB, instead of 5 MiB − 49 KiB (ADR-086). The
licence text is KAI-FCL 1.1 and names Wei Zhang (icetomoyo) as the
copyright owner and licensor. `npm run release <flags>` is the same
command as `node scripts/release.mjs <flags>`, and unknown arguments are
refused. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.4 client
contract is retained; `failureDetail` gains the optional `historyRejected`.
npm publication remains a manual maintainer action.

### Fixed

- An image larger than the provider's pixel limit no longer blocks every
  later request of a session (Issue 449). Requests scale images over 8000 px
  on a side; the transcript and the file keep the original, and the model is
  told the original size. When a provider rejects a request, the images the
  model never accepted are retried at 2000 px and then omitted with the
  provider's reason, even when the error text does not mention images.
  Images it accepted before keep their bytes and the prompt cache. The
  Anthropic-compatible client no longer refuses large non-streaming requests
  locally, which had broken the older recovery, and a 4xx answer is no
  longer reported as a timeout.
- A session whose history the provider keeps rejecting can now be
  recovered (Issue 450). When the same 400, 413 or 422 from the same
  provider and model ends two Runs of a session in a row, the REPL suggests
  `/recover`, and the Host reports `failureDetail.historyRejected: true` so
  clients can offer `sessions.recoverSession`.

### Changed

- The CLI bundle ceiling is now a regression tripwire rather than a fixed cap:
  the largest release CLI build plus a 64 KiB reserve, currently
  5 MiB + 9 KiB (ADR-086). It replaces 5 MiB − 49 KiB, which left a few KB
  of headroom and blocked releases over a few hundred bytes.
- The licence text is KAI-FCL 1.1. Organisational use cannot be presented
  as individual use, modified copies and forks stay under the licence, there
  is no competing use, and licence versions and general terms are stated.
  Wei Zhang (icetomoyo) is named as the copyright owner and licensor.
- `npm run release <flags>` is the same command as
  `node scripts/release.mjs <flags>`. Unknown arguments are refused, so a
  typo such as `--dryrun` never falls through to a real publish.

---

## [0.7.97-rc.4] - 2026-11-28

Fourth release candidate of the v0.7.97 line: the Windows sandbox setup
consent repair (Issue 448). Windows sandbox setup asks for UAC consent once
for the whole setup, including when it replaces an old sandbox account,
which used to ask three times. The wait for the prompt has its own
10-minute clock, separate from the setup steps, so a prompt that only
flashes in the taskbar can still be approved; a prompt approved after that
wait finds nothing to run. `activateKodaXSandbox()` results carry a stable
`code`, the new `onProgress` option reports where setup is, a second caller
waits for a running setup instead of failing after 35 s, and an interrupted
setup is reported as `[windows_setup_interrupted]` instead of a corrupt
marker. The elevated session runs only the sandbox runner whose hash is
built into the native helper. Real-UAC acceptance on the customer machine
remains pending. Every v0.7.96 stable and v0.7.97-alpha.1 through rc.3
client contract is retained; `SandboxSetupOutcome` gains the optional
`code`, and `/sandbox` exports the `KodaXSandboxSetupErrorCode` and
`KodaXSandboxSetupPhase` types. npm publication remains a manual maintainer
action.

### Fixed

- Windows sandbox setup survives a UAC prompt that is approved late
  (Issue 448). The whole setup asks for consent once, including when it
  replaces an old sandbox account, which used to ask three times. The UAC
  wait has its own 10-minute clock, separate from the setup steps, and a
  prompt approved after that finds nothing to run.
  `activateKodaXSandbox()` results carry a stable `code`:
  `setup_lock_busy`, `idle_probe_failed`, `sandbox_account_busy`,
  `elevation_timeout`, `elevation_cancelled`, `elevated_step_failed`,
  `native_artifact_unavailable` or `setup_failed`. The new `onProgress`
  option reports `waiting-for-other-setup`, `awaiting-elevation` and
  `elevated`. A second caller waits for the running setup and reuses it
  instead of failing after 35 s. An interrupted setup is reported as
  `[windows_setup_interrupted]` instead of a corrupt marker.

---

## [0.7.97-rc.3] - 2026-11-27

Third release candidate of the v0.7.97 line: MCP detail on demand
(ADR-083), the PowerShell-free Windows sandbox helper (Issue 443), one
writer lane per independent fix (ADR-084) and temporal artifact evidence
(FEATURE_320). `mcp_search` rows carry an argument signature,
`mcp_describe` accepts up to 10 ids, a call rejected for its arguments
returns the tool's input schema, and each MCP server line in the manifest
can carry a cached one-line purpose. `mcp_call` follows the target tool's
annotations: Plan and Edits run tools marked `readOnlyHint` that are not
destructive, Edits asks before any other MCP tool, and a Session approval
covers one MCP tool with any arguments. A failed read-only built-in names a
same-named MCP tool in its error and never runs it (CAP-025). On Windows,
KodaX no longer uses PowerShell to write its sandbox helper into
`%LOCALAPPDATA%`, which Windows Defender had quarantined: the helper writes
and verifies its own protected copy, a cold start launches no
`powershell.exe`, and a helper that security software removes fails with
the non-retryable `native_artifact_removed_after_provision`. A request
that lists several independent fixes now normally runs one writer lane per
fix. Artifact review samples GIF, animated WebP and MP4/MOV/WebM video:
temporal `artifact_capture` returns PNG frames at the requested seconds,
and video needs the Host's `ffmpegExecutable`. Memory keeps tool outcome
ids unique when a provider reuses a tool call id. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.2 client contract is retained;
`ClientMcpServerConfig` gains the optional `enabledTools` and
`disabledTools`. npm publication remains a manual maintainer action.

### Added

- MCP server configs accept `enabledTools` and `disabledTools` (exact tool
  names). Hidden tools are absent from search and the prompt, and calls to
  them are refused.
- `mcp_search` rows show each capability's arguments, such as
  `(owner, repo, body?)`. `mcp_describe` accepts up to 10 `ids` in one call.
- The MCP manifest can show a one-line purpose for each server, taken from
  its initialize result, so the model knows when a server is worth searching.
- Artifact review can check GIF, animated WebP and MP4/MOV/WebM video.
  `artifact_open` reports the timeline. `artifact_capture` with
  `kind: 'temporal'` returns PNG frames at the requested seconds. GIF and
  WebP decode in the prepared Chromium. Video needs the Host to pass
  `ffmpegExecutable`; without it, video stays unverified. Video files may be
  up to 1 GiB. Samples never count as continuous playback.

### Changed

- A request listing several independent fixes now usually runs them in
  parallel subagents. The root dispatches a writer lane per fix once it
  knows where each fix lives, instead of diagnosing every fix first. Fixes
  that may touch the same files stay in one lane (ADR-084).
- `mcp_call` follows the target tool's annotations. Plan and Edits run tools
  marked `readOnlyHint` (and not destructive) without asking. Edits now asks
  before any other MCP tool. A Session approval covers one MCP tool with any
  arguments.
- A failed read-only built-in no longer runs a same-named MCP tool. Its error
  names the MCP tool, and the model calls it through `mcp_call`.
- MCP tool calls default to a 300-second timeout, restarted by server
  progress. Stopping a Run cancels the call on the server. An explicit
  `requestTimeoutMs` or `MCP_REQUEST_TIMEOUT` still applies.

### Fixed

- Windows: KodaX no longer uses PowerShell to write its sandbox helper into
  `%LOCALAPPDATA%`. Windows Defender quarantined the helper written that way
  (Issue 443). The helper now writes and verifies its own protected copy,
  with the same hash, ACL and atomic-publish checks. A cold start no longer
  launches `powershell.exe`. Existing caches are still accepted.
- Windows: the effect Job supervisor, Job recovery and sandbox process probe
  run in the native helper instead of compiling C# in PowerShell.
  PowerShell is now only a fallback when the helper is unavailable.
- Windows: when security software removes a native component right after
  KodaX writes it, startup fails with `daemon_startup_failed`,
  `reason: 'native_artifact_removed_after_provision'` and
  `retryable: false`. The message says how to restore or allow the file.
  Previously this was a generic "native artifact is unavailable" error that
  was retried.
- An MCP call rejected for its arguments now returns the tool's input schema,
  so the model can fix the call in one step.
- MCP discovery retries HTTP 408, 429 and 5xx twice before failing.
- Editing an MCP server's command, args, env, url, headers or tool filters
  refetches its catalog instead of reusing the stale cache.
- Stdio MCP server stderr no longer surfaces as errors. It is reported only
  when the process exits unexpectedly.
- Memory: tool outcome observations keep unique ids when a provider reuses
  a tool call id within one batch or across rounds of a Run. A repeat
  inside one batch is skipped, because it carries no new result; an id
  already seen earlier in the Run gets a sequence suffix.

---

## [0.7.97-rc.2] - 2026-11-23

Second release candidate of the v0.7.97 line: RepoIntel phase 0, the
reasoning-replay repairs and the `glm-5.4` listing. RepoIntel keeps to what
git can answer by default (FEATURE_317): under the default `auto` mode
agents get `repo_overview`, `changed_scope` and `changed_diff` while the
semantic tools, the injected module/impact context and the background index
build need `repoIntelligenceMode` `full` or `light`, truncated lists report
how many items were left out with no placeholder results, and the index
moves from `.agent/repo-intelligence/` in the workspace to
`<config home>/repo-intelligence/`. Switching models no longer teaches the
new model to write its thinking into the reply: readable reasoning replays
only through the target's reasoning channel and never becomes reply text
(Issue 441), and Gemini and pi-messages endpoints replay tool calls from
another model as real calls and results instead of `<prior_tool_call>` text
(Issue 442). `zhipu-coding` lists `glm-5.4` with the `glm-5.3-flash`
settings; the upstream was overloaded at listing time, so effort, tools,
limits and image input are unverified. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.1 client contract is retained. npm publication
remains a manual maintainer action.

### Added

- `zhipu-coding` lists `glm-5.4`, which went live on the GLM Coding Plan on
  2026-11-23 without an official document. It uses the `glm-5.3-flash`
  settings: 1M context, 131,072 output tokens, thinking always on with the
  GLM-5.3 effort mapping. Cost estimates use the GLM-5.3 rate. A live check
  confirmed the model ID exists, but the upstream was overloaded (error 1305)
  for nearly every request, so effort, tools, limits and image input are not
  verified. Image input stays off until a live check passes.

### Changed

- RepoIntel keeps to what git can answer by default (FEATURE_317). Its
  name-matched semantic index sampled at 42.7% precision and 55.1% recall
  on call targets, yet it was on the default tool surface, in automatic
  context and in background builds. Now:
  - under the default `auto` mode, agents get `repo_overview`,
    `changed_scope` and `changed_diff`. The semantic tools (`module_context`,
    `symbol_context`, `process_context`, `impact_estimate`,
    `relationship_scan`, `cyclic_dependencies`, `semantic_lookup`), the
    injected module and impact context and the background index build need
    `repoIntelligenceMode` `full` or `light`, or
    `KODAX_REPO_INTELLIGENCE=full|light`. Routing signals come from the git
    change set. Direct SDK calls such as `getModuleContext` still run the
    index;
  - truncated lists report how many items were left out, a name the index
    does not know is a not-found error, and an index that does not respond
    reports warming or unavailable. There is no placeholder result and no
    fallback to the largest module;
  - `changed_scope` pages its file list, injected context no longer carries
    timestamps, and an unknown git state counts as changed;
  - the index is stored under `<config home>/repo-intelligence/` instead of
    `.agent/repo-intelligence/` in the workspace. That old directory is no
    longer used and can be deleted.
    `KODAX_REPO_INTELLIGENCE_STORAGE_DIR` overrides the location.
    `target_path` outside the working directory and its Git root is an
    error.

### Fixed

- Switching models no longer teaches the new model to write its thinking
  into the reply (Issue 441). Reasoning from another model used to be
  replayed as `<prior_reasoning>` reply text, and tool turns without
  thinking got a `'...'` thinking block. Models copied both: replies opened
  with the tag while the thinking held only `'...'`. Now:
  - readable reasoning replays only through the target's reasoning channel
    (unsigned thinking on lenient Anthropic-compatible endpoints,
    `reasoning_content` on OpenAI-compatible ones) and is dropped
    elsewhere. It never becomes reply text on any serializer;
  - signatures, redacted thinking and encrypted reasoning still replay only
    to the endpoint that produced them;
  - a lenient tool turn without thinking, or with only `'...'`, carries an
    empty thinking block. DeepSeek still requires one there;
  - replay removes a leading `<prior_reasoning>` segment from earlier
    replies, so already-polluted sessions recover. Stored history is not
    changed.
- Gemini and pi-messages endpoints replay tool calls from another model as
  real calls and results instead of `<prior_tool_call>` text (Issue 442).
  On Gemini, those calls use Google's documented skip signature. On
  pi-messages, the turn comes from an `unknown` origin with zero usage.
  pi-messages has not been tested live.
- Gemini no longer fails its next request after a reply that left an empty
  text block. Switching from Gemini to Kimi's Anthropic-compatible endpoint
  no longer fails for the same reply (Issue 442).

---

## [0.7.97-rc.1] - 2026-11-23

First release candidate of the v0.7.97 line: the model catalog refresh
and the late provider/Host/REPL repairs (Issues 431-440). The
`anthropic` provider lists Claude Fable 5.2 and the `openai` provider
lists the GPT-6.x lineup with per-model effort declarations, defaults
move to `claude-sonnet-5-5` and `gpt-6.2-sol`, and the Codex CLI
bridge falls back to `gpt-6.2-sol`. Native Claude models no longer
fail a forced-tool or legacy `reasoning: false` request, OpenAI strict
tool schemas fall back to non-strict and remember the strict-limit
rejection (Issue 431), and retry classification stops treating any
message that merely contains `limit`, `rate` or `503` as a rate limit
while retrying the real transient shapes (Issue 432). Tool calls an
extension handler makes internally stay out of the Session view and no
longer leave running items behind (Issue 433). Windows process
snapshots and exact termination read through new native exports of
`kodax-windows-sandbox`, so a bash call no longer blocks the Host event
loop for about a second and a submitted message under concurrent bash
load shows after 1.5-2.1 s instead of 5.3-7.3 s (Issue 434). The
memory review scan locks only a session with a stale claim, taking
about 2 s instead of 18 s on a large inbox (Issue 435). The Host and
CLI stop blocking on repeated Git and PowerShell probes — `git config
--get remote.origin.url` is remembered per directory and refreshed
asynchronously, and the CLI and its providers use the installed native
Windows process helper, so a scripted first turn on a fresh Host
replies in 3.9-4.2 s instead of 5.1-5.7 s and an ordinary turn starts
no synchronous process (Issue 439). The memory review receipt is
announced only after its job is durably completed (Issue 440), and the
REPL neither jumps while a reply streams under "Thinking…" (Issue 438)
nor loses a submitted input before the Host view shows it. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.13 client contract is
retained. npm publication remains a manual maintainer action.

### Added

- The REPL shows a submitted input at once instead of waiting for the
  Host view, which adds the user item only after its Run starts. The
  echo row carries the input id, so the Host's own item takes its place
  without a remount once it appears (also inside a merged message or the
  queue), and a rejected, withdrawn or never-started input is dropped
  again.
- The `anthropic` provider lists Claude Fable 5.2 (1M context, 128K output,
  always-on adaptive thinking, effort `low` to `max`, default `high`). It
  uses the same native request path as the Claude 5.5 models. It has not been
  tested live.
- The `openai` provider lists GPT-6.2 Sol / Astra, GPT-6.1 Sol / Terra,
  GPT-6 Sol / Astra / Luna, GPT-5.6 Sol / Terra / Luna, GPT-5.5 and
  GPT-5.4 mini / nano. Each model declares the efforts its endpoint accepts:
  GPT-6.2 and GPT-6.1 Sol and the Astra models cannot turn reasoning off,
  GPT-5.6 and later accept `max`, and GPT-6 and GPT-5.5 do not accept
  `minimal`. Cost estimates cover input up to 272K tokens; above that OpenAI
  bills a higher tier, so the cost is reported as unknown.
- The `anthropic` provider lists Claude Opus 5 and Claude Sonnet 5 (1M
  context, 128K output, effort `low` to `max`, default `high`). Sonnet 5 can
  turn thinking off. Opus 5 can turn thinking off only at `high` or below, so
  KodaX does not offer it.
- Qwen Token Plan lists `qwen3.8-flash`, `glm-5.3` and `deepseek-v4.1-flash`.
  GLM-5.3 cannot turn thinking off. GLM-5.3 and DeepSeek V4.1 Flash send the
  same `thinking` + `reasoning_effort` request shape that already works for
  GLM-5.2 and DeepSeek V4 Pro on this gateway. They have not been tested live
  on Token Plan.
- `zhipu-coding` and `zai-coding` list `glm-5.3-highspeed`, a faster GLM-5.3
  with the same context, output and effort settings. It has no published
  price, so cost estimates use the GLM-5.3 rate. It has not been tested live.

### Changed

- The `anthropic` provider defaults to `claude-sonnet-5-5` (was
  `claude-sonnet-4-6`) and the `openai` provider defaults to `gpt-6.2-sol`
  (was `gpt-5.3-codex`). A configuration that names a model keeps it.
- The Codex CLI bridge falls back to `gpt-6.2-sol` when `~/.codex/config.toml`
  sets no model, and no longer offers GPT-5.3 Codex Spark, which Codex rejects
  for ChatGPT accounts.
- Qwen Token Plan no longer lists the deprecated `qwen3.8-max-preview`. A
  configuration that still names it is sent unchanged and uses the provider's
  default Qwen 3.8 reasoning settings, but image input is no longer declared
  for it.

### Fixed

- Native Claude models (Claude 5.5, Fable 5.2) no longer fail a request that
  forces a tool. These models reject forced `tool_choice`, so KodaX sends
  `auto` up front instead. A legacy `reasoning: false` request now uses
  adaptive thinking on these models instead of failing; only Haiku 5.5 turns
  thinking off.
- OpenAI strict tool schemas fall back to non-strict when a node has no
  `type`. A Claude rejection for exceeding the strict tool limit is
  remembered for the session, so later turns do not repeat the 400
  (Issue 431).
- Retry classification no longer treats any message containing `limit`,
  `rate` or `503` as a rate limit. It retries mid-stream `api_error`
  events, `finish_reason: "error"`, replies cut off after they began,
  gateway "temporarily unavailable" messages and Cloudflare 520/524/525
  (Issue 432).
- Tool calls an extension handler makes through `scope.invokeTool` or
  `executeProcess` are dispatched as nested calls: they keep their
  permission, sandbox and guardrail checks but emit no view-level
  `onToolUseStart` or extension `tool:start`, so Hosts no longer see a
  start with no end. Each execution records the model-issued call that
  owns its item, and the Session view settles a terminal Run's running
  and `awaiting_approval` items as `cancelled`; restore and
  interrupted-Run recovery drop old records with no result and no
  matching `tool_use` (Issue 433).
- Windows process snapshots, start identities and exact termination run
  through new native `__process-snapshot`,
  `__process-start-identities` and `__process-terminate-exact` exports
  of `kodax-windows-sandbox` instead of spawning PowerShell with an
  inline C# helper, which blocked the Host event loop for about a second
  per bash call. Every call falls back to PowerShell when the helper is
  missing or fails. Under concurrent bash load a submitted message shows
  after 1.5-2.1 s instead of 5.3-7.3 s, and Stop is confirmed in
  0.02-1.3 s (Issue 434).
- The memory review inbox scan no longer takes the session-authority and
  branch locks on every session directory: it checks `processing/`
  without a lock first and only a session with a stale claim is locked,
  so one scan on a large inbox takes about 2 s instead of 18 s and a
  session held by another writer no longer stalls it (Issue 435).
- While a reply streamed under "Thinking…", the spinner row and the
  history above it jumped one render before snapping back: ScrollBox
  moved its window in an effect after the content grew, so that render
  drew the grown content through the previous window. A render whose
  geometry props differ from the committed ones now computes the window
  from the incoming props (Issue 438).
- The Host and the CLI stop blocking on repeated Git and PowerShell
  probes. `tryGitRemote` ran `git config --get remote.origin.url`
  through `execSync` about five times per Run (up to 827 ms cold); it
  now remembers the answer per directory and refreshes it
  asynchronously after ten seconds. `runCliMain` installs the native
  Windows process helper for daemon discovery, and `@kodax-ai/llm`
  exposes `installCliWindowsProcessHelper` so CLI providers no longer
  take a PowerShell snapshot on every child start and exit. A scripted
  first turn on a fresh Host replies in 3.9-4.2 s instead of 5.1-5.7 s
  (Issue 439).
- The memory review receipt is announced through
  `onMemoryReviewReceipt` only after its job is durably completed and
  `pending/<job>.json` removed. The v2 drain accepts a notifier from
  `onV2Completed` and calls it at that point; a throwing notifier is
  reported and cannot reopen the job. The receipt is still written
  before completion so recovery cannot replay applied effects
  (Issue 440).

---

## [0.7.97-beta.13] - 2026-11-21

Thirteenth beta of the v0.7.97 line: the Space integration repairs
and Session-read cost fixes (Issues 424-430). A client exit whose
cleanup failed no longer blocks every later start once the old Host
has exited; recovery returns the surviving gap as the reason of a
`ready`/`start_or_connect` result and only `host_shutdown_verified`
proves the old exit (Issue 424). A managed Run started with a prepared
prompt saves and sends the user's exact words instead of the prepared
text, without the duplicated copy in `runManagedTask` results
(Issue 426). `runs.start` reports retired inputs (`mode: 'coding'`,
`agentMode: 'sa'`) as `warnings` on the Run handle (Issue 427), the
daemon maps Runtime failure codes to protocol codes with the original
code in `data.conflict`/`data.reason` instead of `internal_error`
(Issue 428), and integration health reads without the preflight
through `runtime.daemon.integrations()` / `daemon.integrations.get`
(`integrationConfigResilience.healthQuery`, Issue 429). The daemon
preflight reuses cached Session-list and Actor metadata while their
files are unchanged and retries busy Sessions, so its cost no longer
grows with every Session ever kept (Issue 430, about 4.5s to about
40ms on 3230 Sessions). Session first-line reads start at 4KB,
conversation pages read each inline record once (Issue 429), a
Session's malformed-record warning logs once per count per process
(Issue 425), and display-history checkpoints append a bounded delta
during a Run instead of rewriting the whole Session every 500ms.
FEATURE_312/313 register the SDK v2 contract decisions. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.12 client contract
is retained. npm publication remains a manual maintainer action.

### Added

- `runs.start` returns `warnings` on the Run handle when it accepted an input
  that no longer does anything: `mode: 'coding'` and `options.agentMode: 'sa'`.
  The field is absent otherwise, and works over the daemon client too
  (Issue 427).
- `runtime.daemon.integrations()` returns integration health
  (`{ state, domains }`) without running the daemon preflight, so a status
  panel can poll it cheaply. Wire method `daemon.integrations.get`; the Host
  advertises it as `integrationConfigResilience.healthQuery`, and an older
  Host makes the client throw `daemon_upgrade_required` (Issue 429).

### Fixed

- Reading a Session's first line starts with 4KB instead of 64KB and grows
  only for long lines, and a conversation page reads each inline record with
  one read instead of two (Issue 429).
- The daemon preflight reuses each Session's Actor metadata and the Session
  list while their files and directories are unchanged. On about 3000
  Sessions, preflight with no Run dropped from about 4.5s to about 40ms after
  the first call. A Session busy with another process's write is retried
  briefly instead of failing the preflight, and a Session removed during the
  scan is skipped (Issue 430).
- `readActorMetadata()` returns a deeply frozen object that may be shared
  between calls. Copy it before changing it (Issue 430).
- While a Run is active, display-history checkpoints append a small delta to
  the Session file instead of rewriting the whole Session every 500ms. The
  checkpoint after the Run ends rewrites the file, so Sessions at rest look as
  before. A version older than this one that opens a Session mid-Run shows the
  display history from the last full save.
- A managed Run started with a prepared prompt and `context.rawUserInput`
  sends and saves the user's exact words, as the direct engine did. It used
  to save the prepared prompt, so expanded Skill or context text appeared as
  the user's message, and `runManagedTask` appended a second copy to
  `result.messages`. Since beta.12 this affected every root Run, including
  `startKodaX` (Issue 426).
- Over the daemon client, a Session that is healing an Actor settlement
  rejects `runs.start` and `acceptInput` with `conflict` and
  `data.conflict: 'actor_settlement_not_persisted'` (or `_retrying`). It used
  to report `internal_error` with the Host's English message, so a client
  could not tell the Session was recovering. Actor, owner and archived-Session
  failures are mapped the same way, with `not_found` and `invalid_params`
  where they fit (Issue 428).

- A client exit whose cleanup failed no longer blocks every later start after
  the Host has stopped. Once the exact Host exit is verified,
  `readKodaXClientExits`, `readExit` and `listPendingExits` return `ready`, and
  the cleanup failure stays in the receipt as evidence. After the Host process
  is gone, recovery waits only for processes that still run. A failed Host
  resource cleanup, a missing or failed shutdown outcome, a missing process
  identity or an inconsistent receipt now reads `ready` with that gap as the
  `reason`; only `host_shutdown_verified` proves the old exit. A cleanup
  failure while the original Host runs still blocks. A cleanup exception is now recorded as
  `cleanup.state: 'unknown'` rather than `failed`, and an exit with
  `shutdownHost: true` still asks the Host to stop (Issue 424).
- A Session with malformed records logs its warning once per process. Each
  read used to log it again, so a client polling Session views could grow
  `daemon.log` without limit on Hosts older than v0.7.97-beta.5, which added
  rotation (Issue 425).

---

## [0.7.97-beta.12] - 2026-11-20

Twelfth beta of the v0.7.97 line: one prompt chain for every root Run
and a final outcome for every Stop. Every root Run — `runKodaX`,
`startKodaX`, `KodaXClient`, the Runner preset and `runs.start` — now
uses the managed Worker and the same tool text as Space and the REPL,
which also retires SA mode, lets applications shape the managed prompt
through `context.prompt`, and cuts first-request input by about
28-34% (FEATURE_311, FEATURE_310). SDK capability
`actorSettlementConvergence` is now `3`: every Stop settles, a fenced
Session heals in the background without a Host restart, and a Run asked
to stop no longer keeps the Host from stopping (Issues 412-414); a
failed Run reports its real cause in `failure.detail` (ADR-078).
Provider requests carry `X-Session-Id`, new session ids are UUIDv7,
Host `create` and `fork` reject unsafe session ids, and A2A Tasks
continue one Runtime Session per context without reading or writing
the Host owner's memory (Issues 416-418, 423, ADR-077). Constructed
artifacts load only with a machine-local approval, and a directory
alias no longer exposes the trusted project Exec Policy (Issues 419,
422). Every v0.7.96 stable and v0.7.97-alpha.1 through beta.11 client
contract is retained. npm publication remains a manual maintainer
action.

### Breaking

This section was added after release; the entries below under Changed hold
the details. The client protocol is unchanged, but these library exports and
inputs changed:

- `SYSTEM_PROMPT`, `buildSystemPrompt` and `buildSystemPromptSnapshot` are
  removed from `@kodax-ai/coding`, together with the prompt registry slots
  `base`, `runtime-context` and `base-suffix`. They built the retired direct
  engine's prompt, which no Run uses any more. Replacements:
  - to read the shared runtime sections a Run gets (git context, project
    rules, memory, caller overlay), call
    `buildCapabilityContextSections(options, isNewSession)` and render them
    with `renderPromptSections(sections)`, or with
    `buildPromptSnapshot(sections, metadata)` for a hashed snapshot;
  - to shape the prompt, use `context.prompt` (`kodaxGuidance`, `context`
    entries) or `agentProfile` for the persona; `systemPromptOverride`
    replaces only the KodaX identity and guidance.
- Every root Run uses the managed Worker. `runs.start({ mode: 'coding' })`
  and `agentMode: 'sa'` are accepted and ignored. Starting with the next
  release the Run handle lists them in `warnings`.
- Under `runManagedTask`, `context.systemPromptOverride` no longer replaces
  the whole prompt; KodaX still appends its runtime sections.
- A root Run carries the Run Context envelope and, under `agentMode: 'ama'`,
  the Actor and Workflow tools. Use `excludeTools` or a tool policy to drop
  them.
- An enforced Skill that cannot be found reports `skill_not_found` instead
  of `skill_not_registered`.

### Added

- Provider HTTP requests send `X-Session-Id` with the root session id, so a
  gateway such as Kodax-Fabric can reconcile a conversation's requests,
  including those from child agents, workflows and compaction. A configured
  `X-Session-Id` header wins. Endpoints that require a session header, such
  as opencode-go, now accept KodaX requests (Issue 416, ADR-077).

- Applications can shape a managed Run's prompt through `context.prompt`
  (`KodaXPromptSpec`; `prompt` in a product client's execution profile).
  `kodaxGuidance: 'omit'` drops KodaX's coding guidance and Worker identity
  wording and keeps tool and safety contracts. Keyed `rule` and `reference`
  entries travel as Run Context sections, so the system prompt stays cacheable.
  Rules also reach write children. Hosts advertise `promptSpec` v1, and an
  older Host rejects a spec with `daemon_upgrade_required`. See the
  embedder guide.

### Fixed

- A2A tasks no longer use the Host owner's memory. Their Runs get no memory
  hints, cannot record memory, and queue no learning review, so a remote
  caller can neither read the owner's memory nor plant claims in it. SDK Runs
  can opt out the same way with `context.hostMemory: 'off'` (Issue 423).

- When a Host trusts a project's `.kodax/exec-policy.jsonc` and the workspace
  path goes through a directory alias (a junction or symlink, or macOS
  `/var`), text tools can no longer rewrite that policy. A trusted root now
  also matches its project through such an alias (Issue 422).

- A cloned repository can no longer run its constructed tool code just by
  shipping an active manifest. Activation — the policy dialog or the
  self-modify dialog — now records a machine-local approval in
  `<config home>/runtime/construction-approvals.json`, and rehydrate loads
  an artifact only when its project root, kind, name, version and content
  hash all match an entry. Everything else is skipped with a warning and
  counted as `unapproved` in the REPL banner; activate it again to use it.
  Artifacts activated before this fix need one more activation after
  upgrading (Issue 419).

- One-shot CLI Runs no longer print
  `[KodaX] recovering undefined/undefined (undefined, undefined)`. The
  resolved reasoning setting was forwarded as a provider recovery; it now
  reaches its own event.

- On Node 20 and 22, stopping a Run cancels the model request again. After a
  garbage collection, Node's built-in fetch could lose the cancellation, so
  the Run sat in an unconfirmed Stop for five minutes and then reported a
  network failure. Managed Runs now also stop right away when a custom
  provider ignores the cancellation (Issue 421).

- Ordinary requests no longer start with a Skill search, and weak models no
  longer load unrelated Skills (Issue 415, reported on beta.10). Since beta.5
  the compact Worker prompt said "invoke a matching Skill as the FIRST action"
  with no condition. The Skill catalog now asks for a Skill only when its
  description clearly covers the request, and says to work directly
  otherwise. The same audit restored other conditions the compact prompt had
  dropped:
  - knowledge questions are answered directly instead of probing the
    workspace first;
  - the host OS rule applies to commands for this machine, and requests about
    another system get commands for that system;
  - `kodax_manual` is scoped to KodaX itself;
  - routing labels are marked as a guess the request overrides;
  - "open a PR" no longer counts as a review request;
  - a review naming one file or concern is not split across Agents;
  - Script mode no longer presents leaf tools as native.

- In a partly busy session, the Worker no longer starts more child Agents than
  there are free slots. The capacity block states how many child slots are
  free right now. A rejected `spawn_agent` result tells the model to do that
  track itself or start it after a running Agent finishes. The runtime limit
  itself is unchanged.

- A `config.json` that an older REPL left at `agentMode: "sa"` no longer
  sends Space and daemon sessions to the direct engine without Actor tools.
  Product sessions now run AMA whatever that file says.

- In a standalone REPL without a Host, Auto mode can now run a shell
  command that falls back to the host because no OS sandbox is available.
  The AMA Worker called the host review without the current call's context,
  so the review always refused. It now passes the call's Agent, transcript
  and cancellation, as the direct engine already did.

- When a read-only tool fails in an AMA Worker, a same-named MCP tool can
  now serve the call, as it already could on the direct engine.

- With `repoIntelligenceMode: 'off'`, the AMA Worker no longer offers
  repository-intelligence tools or teaches them in its prompt. The direct
  engine already hid them.

- `runtime.close()` no longer leaves Actor repair writing to Session storage
  after it returns, including when close itself fails on a fenced Session.
- An Actor storage reload that never settles no longer holds the Actor mutation
  queue during an owner takeover; it is bounded to the 5-second settlement
  deadline.
- A Stop save that is rejected but still commits is now read back by revision
  and owner instead of being rolled back, so the next save is no longer
  misread as an owner takeover.
- A failed terminal status save after Actor repair no longer becomes an
  unhandled rejection that ends the daemon; the Run reports
  `run_settlement_not_persisted`, and a later Stop can finish it.

- Host `sessions.create({ sessionId })` and `sessions.fork({ newSessionId })`
  reject ids that are not 1-128 characters from `[A-Za-z0-9_-]`, Windows
  device names, and ids starting with `archived-`, with `invalid_params`. An id
  such as `../escape` used to write outside the sessions directory (Issue 417).
- A2A Tasks that share a `contextId` continue one Runtime Session per
  principal, so a follow-up Task sees the earlier exchanges. Since `v0.7.85`
  each Task had started a fresh Session. A Task sent while another Task of the
  context runs now waits for it (Issue 418, ADR-077).

### Changed

- A failed Run now reports why it failed (ADR-078). Before, a Provider
  failure said only "Provider request failed." and dropped the Provider's
  own message, so users and support could not tell a missing model from a
  quota or a proxy error. Now:
  - `KodaXResult.failure.detail`, `errorMetadata.lastError` and Runtime
    `failureDetail.detail` carry the Provider or local error text, with its
    `cause` chain;
  - credentials are removed from that text: the Run's credential, sensitive
    environment values, Bearer/`sk-` tokens, `key=value` secrets, URL
    userinfo and URL query strings; HTML is reduced to text and the detail
    is capped at 1000 characters;
  - `safeMessage` stays a fixed KodaX summary, so code that branches on it
    or on `providerErrorCode` is unaffected.
- On the managed Worker, `runKodaX`, `KodaXClient.send`, `startKodaX().result`,
  `Runner.run(createDefaultCodingAgent())` and `createKodaXTaskRunner` no
  longer reject on expected outcomes. During this unreleased cycle they
  rejected; the direct engine never did. A final Provider failure resolves
  with `success: false`, `failure` and the Session id, so `KodaXClient` keeps
  its Session and the next `send` continues it. A stop resolves with
  `interrupted: true`. Invalid input and context-capacity errors still
  throw. `runManagedTask` still throws, for Hosts that classify the error.
- Every root Run uses the managed Worker, and every entry sends the same tool
  descriptions (FEATURE_311). `runKodaX`, `startKodaX`, `KodaXClient`,
  `createKodaXTaskRunner`, the Runner preset and `runs.start` without `mode`
  used to run the older direct engine and its `system.md` prompt. They now get
  the same Worker as Space and the REPL, so prompt and token optimizations
  reach them too. Signatures are unchanged. What changes for embedders:
  - a root Run carries the Run Context envelope, and under `agentMode: 'ama'`
    also the Actor and Workflow tools; use `excludeTools` or a tool policy to
    drop them;
  - `runs.start({ mode: 'coding' })` is ignored with a warning, and stored
    `coding` Runs resume on the managed Worker;
  - `systemPromptOverride` replaces the KodaX identity and guidance, while
    KodaX still appends its runtime sections;
  - with `systemPromptOverride` or `kodaxGuidance: 'omit'`, the rules for
    when to hand work to child Agents stay while `spawn_agent` is offered;
    `excludeTools` removes them with the tool;
  - `maxIter` bounds the root Run and ends with `limitReached`;
  - a final Provider failure resolves with `success: false` and a stop
    resolves with `interrupted: true`, as before; see the failure entry
    below;
  - an enforced Skill that cannot be found reports `skill_not_found`;
  - `SYSTEM_PROMPT`, `buildSystemPrompt` and `buildSystemPromptSnapshot` are
    removed.

  Persona, override and tool-policy roots now also get the compact Worker
  and tool text, which cut first-request input by about 28-34% in evals. See
  [SDK_MIGRATION.md](docs/SDK_MIGRATION.md#统一提示词链路随-v0797-beta12-发布).

- The skill-creator helper scripts now call the model in the way each job
  needs:
  - `run-trigger-eval.js` measures real triggering. It used to ask a model
    whether one description should trigger. Now it stages the candidate in the
    full product Skill catalog and records whether the first response of the
    AMA root calls that Skill. Tool calls are recorded but not run. Reports say
    `observed_skill_call` and list each attempt's `tool_calls`. Each query now
    costs about one full first request instead of a short judge request.
  - `grade-evals.js`, `analyze-benchmark.js`, `compare-runs.js` and
    `improve-description.js` send one provider request with no tools, instead
    of running an agent loop. Their `--max-iter` flags are gone; the judges'
    `--cwd` is gone too.
  - `run-eval.js` runs on the AMA root, like the product default.

- SA mode is retired from every caller (FEATURE_310). `agentMode: 'sa'` is
  still accepted and selects no behavior, like `amaw`:
  - Product inputs, session settings and `runManagedTask` run AMA;
  - `runKodaX` and a `runs.start` without `mode` treat it as unset.

  The SA-only child-Agent exclusions and the `[Direct Path Rule]` prompt
  overlay are gone. Stored Run records that say `'sa'` stay readable.
  Under `runManagedTask`, `context.systemPromptOverride` no longer replaces
  the whole prompt; the FEATURE_311 entry above says what it replaces.
  See the SA section in [SDK_MIGRATION.md](docs/SDK_MIGRATION.md).

- The self-review note appended after a run of edits no longer says
  "SA mode has no Evaluator". It also no longer suggests re-running the task
  under AMA for an independent Evaluator pass. AMA has had no Evaluator since
  it became a single Worker, so that advice was wrong. The note still asks the
  model to re-read the diff and run the project's checks. An A/B eval found
  that weak models self-review at least as well with the new text.

- **SDK capability `actorSettlementConvergence` is now `3`.** A Stop whose
  Actor settlement cannot be confirmed now always gets a final outcome instead
  of staying `unknown` while Runtime retries. What embedders see:
  - If a Stop's save misses its 5-second deadline and commits later, Runtime
    reconciles it and the Run ends `cancelled` / `interrupted` with Stop
    `confirmed` as usual. Previously every Stop retry failed with "conflicting
    terminal fact" and the UI stayed on "stopping" forever (GitHub #2).
  - If the Actor tree still cannot be confirmed — another owner holds it, the
    snapshot cannot be repaired, or repair runs past 5 minutes — the Run ends
    `phase: 'failed'` with `terminal.code: 'actor_settlement_not_persisted'`,
    `terminal.effectOutcome: 'unknown'` and Stop `confirmed`. A `run.failed`
    event is published, and `runs.await()` resolves.
  - That Session stays **fenced** after the Run ends: `runs.start` rejects with
    `actor_settlement_not_persisted`, and Session history mutations reject
    with `conflict`. Runtime heals the Session in the background without a
    restart: it retries the repair, or, when the repair cannot succeed,
    reclaims the Actor tree from disk the way a restart would and marks its
    unfinished turns `interrupted`. Reclaim waits until every tool call
    admitted before the fence has returned and no other live process owns the
    tree. Then the fence lifts and queued Runs start.
  - A Host restart is needed only when a Session save or a pre-fence tool call
    never returns. While another live process owns the tree, the Session stays
    fenced (`actor_owner_conflict`) and heals by itself once that process
    exits.
  - A fenced Session no longer keeps the Host from stopping. Its Actor turns
    can never commit, so `status.preflight()` leaves them out of
    `activeAgentTurns` and `blockers`. Host stop, `kodax daemon restart`, idle
    exit and a client's complete exit (for example quitting Space) now go
    through. Previously such a Host refused every stop, and quitting Space left
    it running, so the restart could not happen.
  - A Run or Workflow that was asked to stop no longer keeps the Host from
    stopping, even when its executor never returns (a tool call or child
    agent that ignores abort). `status.preflight()` leaves it out of
    `activeRuns`, `activeWorkflows` and `blockers`. Host exit ends that work,
    and the next Host marks the Run `interrupted`. Previously the Run stayed
    `unknown` and every Host stop, including Space's force close, was refused.
  - `runtime.close()` still rejects with `AgentShutdownPersistenceError`
    (`code: 'actor_shutdown_not_persisted'`) for a fenced Actor tree, but it now
    closes the rest of the Runtime before rejecting. When that is the only
    failure, the daemon logs a warning and reports a successful shutdown; the
    next Host reclaims the tree once the old process has exited.
  - `runs.abort()` on a Run whose owner could not be probed at startup now
    probes again. A dead owner's Run is interrupted. A live owner gives
    `conflict` naming that Runtime. An owner still unconfirmed gives
    `conflict` with `retryable: true`, so the client can retry Stop.
  - Workflow-owned Runs follow the same rules.

  **Action for embedders (Space included):** render `failed` +
  `actor_settlement_not_persisted` as "stopped; this Session is recovering",
  not as a model error. Do not offer immediate resend on that Session; enable
  input again when `runs.start` stops rejecting or the next queued Run starts.
  If `runs.start` still rejects with `actor_settlement_not_persisted` a few
  minutes after the Run failed, offer a Host restart to recover the Session.
  Treat `effectOutcome: 'unknown'` as "side effects may have happened". Add
  `requirements: { actorSettlementConvergence: 3 }` to `connectKodaXRuntime` /
  auto-start once you render this state: an idle v2 daemon is then replaced,
  and a v2 daemon that cannot be replaced fails the connection instead of
  leaving Runs `unknown`. Clients that still require `2` keep working
  unchanged against a v3 Host.

- New session ids are UUIDv7 (for example
  `0196f7a2-3b4c-7d5e-8f90-a1b2c3d4e5f6`) instead of
  `YYYYMMDD_HHMMSS_<suffix>`. Existing ids keep working. Code that read the
  creation date from the id must use the stored `createdAt` or
  `lastMessageAt`. `/sessions` and `kodax -s list` now show a time column,
  and the session picker shows the last 8 characters of an id.
- REPL `/clear` saves a non-empty conversation and continues under a new
  session id, like `/new` without the confirmation. It prints
  `/resume <previous id>` to get the cleared conversation back.

---

## [0.7.97-beta.11] - 2026-11-16

Eleventh beta of the v0.7.97 line: readable Session history during a
busy Run and tool-neutral Skills. Older Conversation cache pages, entry
chunks and cursors stay readable and valid while a Run writes: each
cache keeps an append-only revision log (format v11), reads run without
the write boundary or the newest revision, full-save rebuilds keep an
unchanged prefix, and checkpoint saves are throttled to 500 ms, so
scrolling back during a Run no longer fails with "could not be
verified" or `resync_required`; a read blocked by another writer now
reports `reason: 'writer_active'`. `allowed-tools` in a Skill or command
no longer restricts tools, hooks or dynamic context — every call follows
the Host permission mode and sandbox — and the builtin Skills drop the
field while a packaged Electron app resolves them to `app.asar.unpacked`.
Session views retain a failed Run's error item, and `ask_user_question`
reports skipped question texts as `unanswered` in partial results. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.10 client contract is
retained. npm publication remains a manual maintainer action.

### Fixed

- In a packaged Electron app, builtin Skills now resolve to the `app.asar.unpacked`
  copy when it exists. Their reported Skill root was inside `app.asar`, so helper
  scripts such as `node scripts/init-skill.js` failed with `MODULE_NOT_FOUND`:
  a real `node` cannot read archive paths.

- Session views now retain a failed Run's failure: a `type: 'error'` item with
  the Run's `sourceRunId`, its `failureDetail.safeMessage`, placed after the
  Run's input and saved with the session. The CLI-only "Recovery exhausted.
  Type 'continue'..." prompt is no longer written to SDK session views; the
  terminal REPL still shows it.

- An older Conversation cache page or entry chunk stays readable while a Run
  writes to the Session. Reading one used to need the Session write lock and the
  newest revision, so scrolling up during a Run failed with "could not be
  verified" or a `.write-locks` conflict. Each cache now keeps an append-only
  revision log (72 bytes per superseded revision, up to 16,384; when full it
  keeps the newest 8,192 and appends the new one), and
  keeps it when a Run's full save rebuilds the cache with the old entries as an
  unchanged prefix. Those reads come from that prefix without the write
  boundary, and an older cursor reads the same window after the history grows.
  A revision whose entries were rewritten, or that the log does not know, still
  returns `data_changed`. The cache format moves to version 11, so existing
  caches rebuild once on first read.

- A Run checkpoints its display history about twice a second, and each save
  gave the conversation a new revision. Cursors and item ids from an earlier
  page therefore went stale within about a minute of a Run, even though no saved
  message changed. Now they stay valid while their saved messages are an
  unchanged prefix: older pages and their `newer` cursors read at the cursor's
  own revision, `around: { searchItemId }` and saved positions resolve, and
  `resolveHistoryTurn` resolves a history item for fork or rewind against the
  current source. Rewriting a saved message still returns `resync_required` with
  `source_changed`.

- Two races during a busy Run could still expire an older page or search hit.
  A full save writes a new cache generation and deletes the old files, so a read
  that had already taken the old manifest failed with "Conversation page cache
  changed or is unavailable". Such a read now restarts once on the new
  generation; it only does so after an IO error, and only when the generation
  really changed. On Windows, replacing the cache manifest fails with `EPERM`
  while a reader has the old one open. That failure dropped the whole cache, and
  every older revision with it. The manifest replace now retries briefly, using
  the same backoff that Session file saves already use (10, 25, 50 and 100 ms).

- The newest history page stays readable from the runtime that is running a
  Run. A strict read used to wait until that runtime had no write queued, and a
  streaming Run always had one, so `conversationPage` and Session reads timed
  out until the Run ended. A read now waits only for writes queued before it,
  and a later write waits for the read. `sessionViews.flush()` likewise waits
  only for checkpoints requested before the call. A read whose filesystem
  call never returns gives up its turn when its `timeoutMs` budget runs out,
  so later saves of the Run are not held behind it.

- An older-page lookup that hit a revision log Windows would not open (for
  example one being replaced) failed with a raw `EPERM`. It now returns
  `resync_required`, like other revisions the cache cannot prove.

- During a Run, display-history checkpoints are saved at most every 500ms
  instead of back to back. Each one rewrites the whole Session, so the write
  lock was held almost all the time and other processes could not read. A
  `flush()` still saves pending checkpoints at once.

### Changed

- Memory is rebuilt (FEATURE_308). Each memory is now one markdown file with a short index in the system prompt and a single `memory` tool, and it is on by default. A background step after each run reflects on the session, saves what you stated or corrected, keeps inferred notes as candidates until a second session or you confirm them, archives stale inferred notes, and proposes reusable procedures as skills that wait for your review in `/learn ready`. It makes at most 10 model calls per day, and it skips CLI-bridge providers. After a tool call fails, the agent is reminded to check whether a note covers that failure. `/memory` lists your notes and unconfirmed candidates, and can show, approve or forget one. When the index is full, the remaining notes are linked from `MEMORY.more.md`. Your existing memories in every scope are copied into the new store once; the old files are left in place. Set `KODAX_MEMORY_NOTES=0` to keep the previous memory.

- A `resync_required` error caused by another writer holding the Session during
  the read now has `data.reason: 'writer_active'` instead of `source_changed`.
  The saved history may not have changed, and a short retry of the same read
  usually succeeds. `ClientHistoryResyncReason` gains `'writer_active'`, and
  `SessionReadError` has an optional `reason` field.

- `allowed-tools` in a Skill or command no longer restricts tools, hooks or
  dynamic-context commands, in the SDK and in the REPL. Claude Code treats the
  field as preapproval for the invoking turn, so third-party Skills that declare
  it were blocked from tools the user's permission mode allows. The Host
  permission mode and sandbox now decide every call. The field is still parsed
  and kept in the Skill policy identity, so existing checkpoints restore;
  invalid entries are no longer reported, since they no longer have an effect.
  Skill prompts, managed-task prompts and the fork config of `SkillExecutor` no
  longer list the field, and the `skill-creator` validator reports it as an
  ignored-field warning instead of checking its type.

- The builtin `code-review`, `git-workflow`, `skill-creator` and `tdd` Skills
  no longer declare `allowed-tools`, and `init-skill.js` no longer writes one into
  new Skills. A model-activated Skill's `allowed-tools` narrows every tool for the
  rest of the Run, so loading one blocked `web_fetch`, `spawn_agent`, todos and
  Windows PowerShell commands unrelated to the Skill. Tools stay governed by the
  Host's permission mode and sandbox.

- `ask_user_question` with `questions[]`: when the host answers only some
  questions, the result adds `unanswered`, the skipped question texts in
  question order. Hosts keep returning a map of the answered questions only.
  An empty map now returns the same `unanswered/skipped` result as a skip.
  Duplicate question texts in one batch are rejected before asking, since an
  answer map keyed by text cannot tell them apart.

---

## [0.7.97-beta.10] - 2026-11-15

Tenth beta of the v0.7.97 line: merged-input acknowledgement in the
Space client contract. `ClientViewItem.inputIds` names every accepted
input the Host merged into one canonical user message, head (`inputId`)
first, on live views, restored sessions and read history alike, so a
client retires each merged input's pending bubble without per-input
reads; the field is absent on unmerged messages and legacy history. A
Host restart between saving a merged user message and marking its batch
submitted no longer restores the merged non-head inputs as `queued`.
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.9 client contract
is retained. npm publication remains a manual maintainer action.

### Added

- `ClientViewItem.inputIds`: when the Host merges queued `after_turn` inputs
  into one user message, its view and history items name every merged input,
  head (`inputId`) first. Clients can retire each merged input's pending
  bubble. Absent on unmerged messages.

### Fixed

- A Host restart between saving a merged user message and marking its batch
  submitted no longer restores the merged non-head inputs as `queued`. Every
  pending-input restore now treats `inputIds` as consumed, as the merge path
  already did.

---

## [0.7.97-beta.9] - 2026-11-13

Ninth beta of the v0.7.97 line: data root relocation for Space
(FEATURE_306), steer withdrawal, and two Host fixes from Space
integration. `resolveKodaXHome` resolves the data root without touching
`process.env`, and `copyKodaXDataRoot` copies a data root into an empty
target. The copy runs under an incomplete marker, skips per-Host state,
refuses a running Host and rebases absolute paths into the old root.
`inputs.withdraw` can take back an undelivered `steer` input. A client
exit stop is refused at once while a peer is attached (Issue 410). A
failed Windows daemon launch names its cause (Issue 409 follow-up).
A relative `KODAX_HOME` is now ignored with a warning. Every v0.7.96
stable and v0.7.97-alpha.1 through beta.8 client contract is retained.
npm publication remains a manual maintainer action.

### Added

- `resolveKodaXHome({ env?, homeDir? })` (`@kodax-ai/kodax/agent`): a pure
  resolver for the data root. `getAgentConfigHome()` now delegates to it, and
  `packages/repl` session resume no longer reads `KODAX_HOME` itself.
- `copyKodaXDataRoot({ from, to, exclude?, onProgress?, signal? })`
  (`@kodax-ai/kodax/runtime`): copy-only data root relocation that skips
  per-Host state and refuses a non-empty target or a running Host. The copy is
  assembled inside the target under a `KODAX_DATA_ROOT_COPY_MARKER` file, so a
  drive root or mount point can be the target. Absolute paths into the old
  root inside `.json` / `.jsonl` files are rewritten to the new root
  (`rebasedFiles`), so MCPB servers, session images, tool-output files and
  workflow snapshots keep resolving after the old root is deleted. A failed run
  removes only what it created; a target left by a crashed run is refused
  (`target_incomplete`) rather than cleared, and an unreadable Host lock counts
  as a running Host.

### Changed

- `inputs.withdraw` now takes back a `steer` input until its Run claims it
  at a safety point, returning the complete original text and attachments.
  It used to fail with "Input is bound to its target Run". Once delivery has
  claimed the input, withdrawal is still an explicit `conflict`. A Runtime
  safety point now claims queued interrupt input before writing it to
  history, so a concurrent withdrawal can no longer report success for input
  the model already sees. `MessageQueue.requeue` restores claimed messages
  with their original ids when that write fails.
- A relative `KODAX_HOME` is ignored (the default `~/.kodax` is used) instead of
  being used as a path relative to the working directory; `resolveKodaXHome` reports it as
  `ignoredEnv`, the CLI prints a warning naming it, and the skill-creator
  scripts follow the same rule instead of always using `~/.kodax/skills`.
- `docs/SDK_MIGRATION.md` now states that `homeDir` / `--home` name the base
  directory owning `.kodax`, while `KODAX_HOME` names the data root itself.

### Fixed

- Client cleanup no longer stops on a pending `steer` input of the departing
  client; the input settles with its Run.
- A `steer` input whose Run completes or fails before delivering it now reads
  `dropped`. It used to stay `queued` while every withdrawal failed.
- A `steer` withdrawal interrupted by a Host stop no longer comes back: Run
  recovery honors the persisted withdrawal and does not deliver the input.
- A failed Windows daemon launch now names its cause. The native Job
  supervisor appends its failures to `bootstrap.log` as `[Error]` lines
  (the launcher deletes the ready file that used to be the only record),
  and the startup error quotes only a line written by the failed attempt,
  never one left by an earlier start. The supervisor no longer ignores a
  failed `ResumeThread`, a failed cleanup of an unassigned daemon or an
  unreadable exit code. A cleanup failure tells the user that retrying or
  restarting the application releases it (Issue 409).
- A client exit that asks to stop the Host now gets `connected_clients` at
  once while another client is attached. It used to drain the Host and run
  the full preflight first, which took up to 17 seconds and rejected the
  other client's work in the meantime (Issue 410).

---

## [0.7.97-beta.8] - 2026-11-12

Eighth beta of the v0.7.97 line: the Windows daemon startup reliability
repairs from the customer incident report (Issue 409). The fail-closed
startup path no longer compiles C# through PowerShell: Job membership,
kill-on-close and both creation identities are verified by the bundled,
hash-verified native `__daemon-job-identity`, and the startup Job owner
is the native `__daemon-job-supervise` helper, which starts the daemon
suspended, assigns it to the kill-on-close Job before resume and
publishes readiness atomically. Failed starts keep their exact cleanup
handles, admissions for the same home/slot serialize until cleanup
settles, `child_exit` is retryable, a competing startup owner must be
alive to matter, and a child that exits carries its last bootstrap
error line. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.7
client contract is retained; no SDK surface changes. npm publication
remains a manual maintainer action.

### Fixed

- The daemon Job proof no longer compiles C# in PowerShell: the bundled,
  hash-verified native `__daemon-job-identity` reads Job membership,
  kill-on-close and both process-creation identities within a 10-second
  deadline (previously 5), retries once when the probe could not run, and treats native
  refusals as final while unverified ownership still fails closed
  (Issue 409).
- The startup Job supervisor no longer uses PowerShell `Add-Type`. The
  native `__daemon-job-supervise` helper owns the named kill-on-close
  Job: the daemon starts suspended and is assigned before resume,
  readiness is published atomically with retries for transient sharing
  violations, a pre-existing Job of the same name is refused, and
  failures before readiness are written to the ready file (Issue 409).
- A failed startup retains its exact child/supervisor cleanup handles and
  admissions for the same home/slot serialize until cleanup settles, so a
  replacement cannot overlap unfinished cleanup (Issue 409).
- `child_exit` startup failures are retryable, and a dead owner left in
  the lock no longer hides an immediate child exit behind the full
  startup timeout; the message carries the child's last `bootstrap.log`
  `[Error]` line (Issue 409).

---

## [0.7.97-beta.7] - 2026-11-12

Seventh beta of the v0.7.97 line: the Space SDK image projection,
attachment and approval-attribution repairs triaged from the Space
integration report (Issue 408). User image observation labels no longer
leak into the current view, canonical history or search, the Host
attachment reader accepts all four supported image formats, the
read-only visual tools resolve to the `read` capability, and extension
`tool:before` approvals carry structured per-extension attribution.
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.6 client contract
is retained; the corrections tighten projections without adding
requirements. npm publication remains a manual maintainer action.

### Fixed

- Model-facing observation labels on accepted user images are no longer
  projected as user text. The current view, history reads and search return the
  user's original text (including leading/trailing whitespace), image-only
  inputs stay visible, and image observations surface as optional
  `attachments[].observationId/width/height/sha256`. Saved beta.5/beta.6
  inputs are projected the same way without rewriting their canonical model
  context, and clients stop parsing labels or the `.media` layout themselves
  (Issue 408).
- `sessions.readItem(..., { part: 'attachment' })` reads PNG, JPEG, WebP and
  GIF, validated by their actual bytes and dimensions, and returns the actual
  `mediaType` beside the existing SHA256, width/height and bounded chunks.
  History attachment IDs resolve as well as live view IDs. The 512 KiB chunk
  and 10 MiB image limits and the expected-hash checks are unchanged
  (Issue 408).
- `visual_history`, `visual_inspect` and `visual_read_pixels` resolve to the
  `read` capability instead of falling through to the conservative `subagent`
  tier, and every registered built-in tool has an explicit capability entry
  covered by a completeness test (Issue 408).
- Extension `tool:before` approval requests carry optional
  `options.extensionAsks: { extension, reason }[]` naming each asking
  extension with its original reason, preserved through aggregation, child
  forwarding, the Host registry and both client adapters, so a product UI no
  longer overwrites the reason with its own risk explanation. The aggregate
  `reason` remains the readable fallback for older Hosts; absence of the new
  field does not identify the approval's origin (Issue 408).

---

## [0.7.97-beta.6] - 2026-11-11

Sixth beta of the v0.7.97 line: one Host per `KODAX_HOME` (ADR-075,
FEATURE_305). The breaking change removes the Host-location `profile`
from the SDK entry points and the `kodax daemon`/`a2a serve` commands; a
legacy-slot Host that an older Space started is still found through the
storage-owner redirect, and its profile-split Session state merges once
(Issue 407). Space and the CLI share one compatible Host across
installations (Issue 405), and a CLI started beside Space's Host attaches
to it and keeps provider credentials (Issue 406). The standalone binary's
Linux floor drops to glibc 2.17 (Issues 403–404), a failed native text
addon load no longer crashes the next tracked write (Issue 402), and
Session settings no longer drift with shared user defaults. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.5 client contract is
retained except the removed `profile` option; the glibc and
permission-grant behavior changes are listed under Compatibility. npm
publication remains a manual maintainer action.

### Removed

- **Breaking: one Host per `KODAX_HOME`; the Host-location `profile` is
  removed** (ADR-075, FEATURE_305). The `profile` option is gone from
  `ensureKodaXRuntime`, `connectKodaXRuntime`,
  `createKodaXRuntime({ mode: 'daemon' })`, `getKodaXRuntimeOwnerState`,
  `waitForRuntimeDaemonShutdown`, `ensureKodaXClient`, `connectKodaXClient` and
  `readKodaXClientExits`, and `--profile` is gone from `kodax daemon
  start|stop|restart|status|logs|serve` and `kodax a2a serve`. Passing it fails
  with `runtime_host_migration_required`: `<api> no longer accepts "profile":
  one Host serves each KODAX_HOME`. Fix: delete the option. To isolate Hosts,
  use a separate `homeDir`, `--home` or `KODAX_HOME`. `identity.profile` stays
  on the wire and is deprecated. See [One Host per KODAX_HOME (profile
  removed)](docs/SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed).

### Fixed

- Passive connections, exit receipts and `kodax daemon stop|status|logs` now
  find the Host that serves the home when an older Space started it under
  another name (`coder`). Session settings, order, queued inputs and
  Session-scoped permission grants that older Hosts split by profile are merged
  once into the one Host's state when it starts; global grants approved in such
  a Host are dropped and must be approved again (Issue 407).
- A failed load of the native text addon no longer crashes KodaX on the next
  `edit`, `write` or `multi_edit`. The first failure is final for the process.
  Later writes and `kodax doctor --native-text` report the same loader error
  without loading the addon again (Issue 402).
- The Linux standalone binary's native text authority now loads on glibc 2.17
  hosts such as Anolis 7 and other RHEL/CentOS 7-family systems. Linux addons
  build in digest-pinned `manylinux2014` images, and CI rejects any addon that
  needs a `GLIBC_*` version newer than 2.17 (Issue 403).
- Trusted text writes work on Linux kernels older than 5.8, such as 4.18 and
  4.19. Those kernels do not report mount IDs through `statx`, so the authority
  reads the same mount ID from `/proc/self/fdinfo` (Issue 404).
- KodaX Space and the CLI can run together when they come from different
  installations, such as a source build, a local package or a newer CLI next to
  Space's bundled SDK. A launcher now uses any running Host that supports the
  capabilities it needs. A launcher replaces only an idle Host, and only when that
  Host runs an older version or a stale build of the same installation. A busy
  Host is no longer retried until the 60-second startup deadline (Issue 405).
- A CLI started while KodaX Space is open now works with Space's Host. Before,
  `kodax daemon start` failed with `The Host owner changed while startup was
  being verified`, and every model request failed with `Provider credential
  authorization requires the approved Host profile`. `daemon start` now
  verifies the Host it actually attached to. Provider credential leases are
  bound to the authenticated Host only, not to its profile name (Issue 406).
- Session settings no longer drift with shared user defaults. The Host
  captures user-level Session defaults once at creation (or on first access
  to legacy settings), persists that snapshot beside the raw overrides
  without changing their revision, and merges the layers only for effective
  views and execution. Global configuration changes affect future Sessions;
  clearing the model or effort choice also clears its captured fallback;
  fork and recovery copy both layers, and clients observing the same
  Session still share changes.

### Compatibility

- The supported Linux glibc floor drops from 2.28 to 2.17 for the standalone
  binary. The npm package still needs a Node build for the host, and official
  Node 20 requires glibc 2.28.
- The one-time state merge imports only permission grants scoped to one
  Session. Global grants approved in a Host that an older Space started under
  another name are dropped; approve them again where needed (Issue 407).

---

## [0.7.97-beta.5] - 2026-11-10

Fifth beta of the v0.7.97 line: the `KodaX-next-dev` integration plus
post-beta.4 repairs. Extension `tool:before` applies on every dispatch
path, fails closed, and can ask a person to approve one call (FEATURE_304);
the Responses WebSocket follows the environment proxy and private root CAs
are documented (FEATURE_303); model writes to agent-home extensions and
integrations, cloud metadata reads and public-to-private `web_fetch`
redirects are refused (Issues 378–385). `read` pins accepted images as
durable observations that `visual_history`, `visual_inspect` and
`visual_read_pixels` page, re-display and sample across restarts,
compaction and forks; their whole-task value remains unproven. Follow-up
Runs keep the Managed Run Context in place, scoped tool contracts appear
when relevant, and child usage is charged to the root goal budget. Windows
commands stay sandboxed after a profile file is replaced, cold Host starts
skip extinct Run child records, and the idle Host expires retired
agent-home state and rotates `daemon.log`. Optional CLI integrations, ACP
and hosted A2A load on demand, keeping the audited 49 KiB headroom under
the unchanged 5 MiB limit. Every v0.7.96 stable and v0.7.97-alpha.1
through beta.4 client contract is retained; the security-driven behavior
changes are listed under Compatibility. npm publication remains a manual
maintainer action.

### Added

- Skills can use `${CLAUDE_SKILL_DIR}` or `${KODAX_SKILL_DIR}` for the skill
  root, written with forward slashes, for example
  `node ${CLAUDE_SKILL_DIR}/scripts/check.js`.
- Proxy and private CA support (FEATURE_303). The OpenAI Responses WebSocket
  follows `HTTPS_PROXY`/`HTTP_PROXY` and `NO_PROXY`: on Node 22.21+ or 24.5+
  with `NODE_USE_ENV_PROXY=1`, and in the standalone binary. When a proxy
  variable is set but some requests would bypass it, the Host logs a
  `runtime:network` warning that names the variable without its value.
  `NODE_EXTRA_CA_CERTS` is documented for private root CAs.
- Extension `tool:before` can return `{ decision: 'ask', reason }` to have a
  person approve one call (FEATURE_304, ADR-071). The ask reaches a person in
  every permission mode, including Full Access and calls a saved grant already
  allows. A block from any handler still wins. The request carries the reason
  and no grant suggestions, so it can only be allowed once or rejected. Hosts
  implement the new optional `KodaXEvents.requestToolApproval`; without it an
  ask blocks the call. Runtimes advertise `toolHookAsk: { version: 1 }`.
- `read` pins each accepted image as a durable observation and returns its
  `observationId` with the image. Three new tools work on accepted
  observations: `visual_history` pages them, `visual_inspect` re-displays one
  to four whole images or regions in order, with optional nearest-neighbor
  enlargement, and `visual_read_pixels` returns exact grid-center RGBA samples
  as text. Regions, enlargement and sampling accept static 8-bit RGB/RGBA PNG
  only; other formats re-display whole.
- Accepted observations survive Host restarts, repeated compaction and Session
  forks. Originals are stored under `<sessions>/.media/`, forks copy them to
  the child Session, and a restored Run re-verifies the stored bytes against
  their hash. An image queued while a Run is busy is pinned when the input is
  accepted, so later delivery never rereads the original file.
- Typed images in MCP tool results and `mcp_read_resource` responses become
  observations, with the same output-capacity checks, when the call runs in a
  Runtime-owned Session. Sessions without a visual owner keep the previous
  inline images.

### Security

- Extension `tool:before` now applies on every dispatch path: AMA with a
  combined Session runtime, AMA without `events`, and nested calls from
  constructed tools. A bridged `tool_call` fires the hook and asks for
  permission once (Issue 378).
- An allow no longer ends `tool:before` evaluation, so any handler can still
  block. A handler that throws or does not answer within 10 seconds blocks the call, and
  the message names the extension (Issue 379).
- The model can no longer write `<agent home>/extensions` or
  `<agent home>/integrations` with text tools in any mode, including Full
  Access, or with Shell where the sandbox is active. The Host loads both as
  trusted code and live integrations (Issue 380).
- These model-side protections also cover the agent home of an open inline
  Runtime built with `homeDir`, not only the process agent home (Issue 385).
- `web_fetch` refuses cloud metadata addresses on every hop and refuses a
  redirect from a public site into the private network. Direct LAN, VPC and
  intranet targets still work (Issue 381).

### Changed

- Load optional CLI integration commands, ACP, and hosted A2A serving when
  selected, preserving command help and Host lock/diagnostic ownership while
  retaining the existing 49 KiB CLI bundle reserve.
- The official sandbox extension asks a person before a recursive delete or a
  delete outside the workspace, instead of blocking `rm -rf` and
  `Remove-Item -Recurse` outright. `git reset --hard` is still blocked.
- The Windows effect Job supervisor reports its `Add-Type` compile time and
  startup time through `runtime:windows` diagnostics, and reports startup
  failures and timeouts as warnings.
- A follow-up Run in the same Session keeps the earlier Managed Run Context in
  place and appends a short context update instead of a new full envelope, so
  the prompt prefix stays stable and providers with prompt caching can reuse
  it. Forks, reopened Runtimes and changed history still install a full
  envelope.
- Scoped tool contracts appear when they become relevant: `worktree_create`,
  `worktree_remove` and `session_history_read` are described inside
  `tool_call` until the model uses them, `visual_inspect` and
  `visual_read_pixels` stay hidden until the Session holds image evidence, and
  `exit_plan_mode` is hidden outside Plan mode. The Skill catalog and
  Actor-capacity text are compacted. Only the request changes; measured
  offline, first requests are about 1.4K–1.5K tokens smaller in each work mode.
- Deferred-tool hints say each resident schema can be called directly, and
  past `tool_search` results drop parameter blocks the current tool contracts
  already carry. `tool_search` remains available; receipts and persisted
  evidence stay complete.
- Builtin child Agent requests use a compact projection of their audited tool
  contracts plus the shared `spawn_agent`, `wait_agent` and Todo obligations.
  SDK inputs, live permissions and persisted contracts stay canonical.
- Move the README demo animation into `assets/`.
- Move the Vitest tier configs, tier lists, and shared setup file into
  `tests/config/`. The root `vitest.config.ts` and every `npm run test:*`
  script are unchanged; direct runs now use
  `npx vitest run -c tests/config/vitest.<tier>.config.ts`.
- Remove the per-release notes from `README.md` and `README_CN.md`; every
  removed release already has its entry in this changelog, which the READMEs
  now link instead. The Chinese learned-Skill promotion guide moves into the
  built-in Skills section, matching the English README.
- Remove `docs/CLAUDE.md`, an outdated copy of the root `CLAUDE.md` that Claude
  Code also loaded for work under `docs/`. The root file is the single rule
  source.

### Removed

- Remove the unmaintained Docker build files (`Dockerfile`,
  `docker-compose.yml`, `.dockerignore`). They still copied the retired
  `packages/skills` workspace and could no longer build; KodaX ships as the
  npm package and standalone native binaries.
- Remove the repository-root `config.example.jsonc` copy and the placeholder
  `clients/` directory. `config-templates/` remains the single template
  source, and setup still writes `config.example.jsonc` into the config home.

### Fixed

- Skill activation now lists support files outside `scripts/`, `references/`,
  `assets/`, `templates/` and `resources/`, such as a root-level
  `REFERENCE.md` or `agents/grader.md`, with their absolute paths. Before, the
  model got no path for them, and child agents could not find them. Skill
  revisions and isolated script snapshots are unchanged.
- In the REPL, edited, added and removed Skills take effect on the next request
  without `/reload`. A Run that is already in progress keeps the Skill bodies it
  activated. `SkillRegistry.refreshIfChanged()` exposes the same check to SDK
  hosts.
- The packaged `skill-creator` Skill no longer ships its `.d.ts` typing files,
  which added 14 unused lines to its activation file list.
- Preserve closed Shell stdout/stderr when owner cleanup settlement fails,
  keeping large output in sealed recovery files and retaining the Unknown
  cleanup state and retry fence without replaying the command. Failed artifact
  registration retains the recovery references; unavailable recovery storage
  returns an explicit incomplete receipt instead of oversized inline output.
- Artifact clients can read PNG evidence after the Host pins it to a Session
  archive, preserving exact invocation binding and original pixel checks.
- User Skills load from the agent home (`KODAX_HOME` or `setAgentConfigHome()`)
  instead of always from `~/.kodax/skills`. `~/.agents/skills` is unchanged
  (Issue 382).
- Nested `wf.workflow(name)` calls and `kodax "/name"` print mode read personal
  workflows and commands from the agent home, the same place the REPL saves
  them (Issue 384).
- On Windows, sandboxed commands stay sandboxed after another program replaces
  a profile file such as `~/.claude.json` or `~/.gitconfig`. The replaced file
  gets its sandbox access back at the next command, and a setup-owned
  directory that lost its access becomes unreadable for that command instead
  of moving every command to host execution. The REPL footer reports
  `Sandbox cannot read <dir>; run kodax sandbox setup` (Issue 399).
- A cold shared Host start no longer rereads Run child records whose owner and
  every recorded process are gone; they move unchanged to `.unresolved/`. On
  one home with about 1,300 such records this removed about 6 seconds from
  each cold start (Issue 398).
- The idle Host expires agent-home state that no current code reads: retired
  Run event journals, filesystem-effect ledgers, sandbox request files and the
  old sandbox runner copy after 30 days untouched, and `.unresolved` child
  records after 90 days. `daemon.log` rotates to `daemon.log.1` at 2 MiB and
  `kodax daemon logs` reads both; `debug` diagnostics are no longer written to
  it. Deleting a Session also removes its settings, order counter, empty
  pending-input file and execution facts (Issue 400, ADR-074).
- Extension `exec` on Windows passes `PSModuleAnalysisCachePath` and
  `LOCALAPPDATA` to PowerShell, so it keeps its module analysis cache instead
  of rescanning every installed module on each call, which took over 20
  seconds on CI runners (Issue 386).
- The Session layout migration lock records the owner's process start
  identity, so a reused PID no longer keeps a stale lock alive. Migration and
  read-boundary errors show the full lock path.
- Child Agents no longer see `get_goal`, `create_goal` or `update_goal`, and
  their provider usage is charged once to the root goal budget (Issue 377).
- `session_history_search` hits carry an `entryRevision` that
  `session_history_read` accepts, so ordinary appends to the Session tail no
  longer make the read stale. The whole-history `revision` stays strict.
- Stale temporary transcript snapshots are cleaned asynchronously within the
  existing read budget, so concurrent Session reads no longer wait for the
  scan.

### Compatibility

- Embedders that run AMA without `events` now get their extensions'
  `tool:before` decisions applied. Nested constructed-tool calls now ask for
  permission in default mode and respect the active tool set.
- An extension that returned an early allow no longer stops later handlers. A
  throwing or hanging policy hook now blocks instead of allowing.
- The agent can no longer install an MCP server or extension by editing
  `integrations/` or `extensions/`. Users do that through `kodax mcp add`, the
  integration commands or a Host UI.
- `web_fetch` follows up to 20 redirects itself and decodes gzip, deflate and
  br. Its 12-second deadline, 512 KiB cap and tool description are unchanged.
  Behind an environment proxy only address literals and the proxy's own
  address are checked, and a hop the proxy resolved counts as public.
- With `KODAX_HOME` set, user Skills, personal workflows and commands in
  `~/.kodax` are no longer found. Move them to `<KODAX_HOME>/skills`,
  `<KODAX_HOME>/workflows` and `<KODAX_HOME>/commands`.
- `visual_history` is in the default tool list of Runtime-owned Sessions, and
  `read` labels each accepted image with an `observationId`. Observation IDs
  are opaque: file names, paths and view labels are not accepted. Sessions
  without a visual owner see no visual tools, and `read` behaves as before.
- The Host deletes the retired agent-home state listed under Issue 400 by
  itself. Only that exact list is ever removed; Sessions, Run records, tool
  results and memory are kept, and `daemon.log` keeps at most two
  generations. A Host downgraded to v0.7.96 finds no Run event journal for
  Runs older than 30 days.
- `ClientSessionView.sandbox` is a new optional field with the Session's
  latest shell sandbox health; on Windows an applied observation can list
  `degradedReadRoots`.
- `session_history_search` hits and read results add `entryRevision`; callers
  that ignore it keep the strict whole-history `revision` behavior.

---

## [0.7.97-beta.4] - 2026-11-08

Fourth beta of the v0.7.97 line: Space SDK instruction and history
contract repairs. AGENTS-only editor loading returns beside a new tagged
instruction loader whose ordered sources carry `kind:'agents'|'rule'`
with typed skip diagnostics. History contract v2 validates
revision-fenced complete turn targets for Fork, Rewind and Retry under
the storage lock, replaces stale results with the shared
`resync_required` error contract, and adds ordinary bidirectional
paging, cancellable budgeted reads and bounded source reuse without
extra Provider requests. The SDK negotiates v2 on the wire while strict
v1/beta.3 clients keep their original response shapes; typed SDK/Host
capability checks and optional Product launcher requirements arrive
without new mandatory basic-startup gates, and model prompts are
unchanged. The CLI embeds its native manifest map compactly without
unreachable copies, keeping the audited 49 KiB headroom under the
unchanged 5 MiB limit. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.3 contract is retained.
npm publication remains a manual maintainer action.

### Fixed

- Restore the AGENTS-only editor loader; keep tagged Markdown rule sources and
  structured skip diagnostics through the new instruction loader.
- Validate complete history turn targets for Fork/Rewind/Retry under the storage
  lock, unify stale-history recovery, add ordinary bidirectional paging and
  cancellable budgeted reads with bounded source reuse.

### Added

- Expose typed SDK/Host capability checks and optional Product launcher
  requirements; retain basic-startup compatibility and idle Host self-healing.

### Changed

- Embed the CLI's native manifest map compactly: drop the single-manifest
  copies the runtime never reads once the platform map is embedded, and the
  `legal` entries and pretty-printing it never parses. The SDK
  capability-vocabulary and history contract v2 additions had ended the
  five-native universal build 1,948 bytes past the audited 49 KiB CLI
  headroom; it is now 356 bytes under it. Packaged manifest files and their
  audited legal hashes are unchanged and no reserve is lowered.

---

## [0.7.97-beta.3] - 2026-11-08

Third beta of the v0.7.97 line: a repair release for long-context recovery,
durable Actor settlement and saved Session history. Context-capacity errors
recover through bounded reads, adaptive compaction budgets and strict
complete-summary parsing that retain original tool evidence and report
capacity failure instead of stalling; a paged original input replaced by
capacity admission stays unread so the model reads it again. Independent
Actor Runs settle only from the exact Turn's durable terminal state and
reconcile both crash windows without replaying completed execution; Session
work mode locks after the first accepted root Run and survives Actor
settlement, checkpoint recovery and verified legacy generation recovery. The
`productHistoryLocation` and `productHistoryTurnResolution` Host capabilities
locate saved history around search hits and resolve complete turns for Fork
and rewind, legacy view items read their full bodies through their original
owner, and Markdown rule fragments load from `~/.kodax/rules` and
`.kodax/rules`. Interrupted Host exits recover from verified Windows
containment evidence, identical Host builds are shared across installations,
abandoned daemon publications are removed in bounded idle rounds, and Windows
startup requests only the boot-identity property. DOCX visual review converts
through a host-supplied LibreOffice by default and discloses field
recalculation; Windows LibreOffice runs through its `soffice.com` console
twin. Complete audited Windows programs ship as byte-verified resources in
npm packages and native archives, restoring the 49 KiB CLI reserve beneath
the unchanged 5 MiB limit. Bounded real-model probes use a 64K application
budget and do not validate native sub-100K models or arbitrary whole-document
reading quality. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.2
contract is retained. npm publication remains a manual maintainer action.

### Added

- Locate saved conversation history around a search hit or a proven source
  with `productHistoryLocation`. Resolve a complete turn, including persisted
  tool results, for Fork and rewind with `productHistoryTurnResolution`.
  Both Host capabilities can be requested at connection time.
- Load Markdown rule fragments from `~/.kodax/rules/*.md` and the project's
  `.kodax/rules/*.md` into Project Rules beside AGENTS.md. Isolated worktrees
  inherit the original project's fragments; symlinked or oversized fragments
  are skipped with a diagnostic.

### Changed

- Package the complete audited Windows containment programs as byte-verified
  resources, restoring 49 KiB of CLI reserve beneath the existing 5 MiB limit.

### Fixed

- Read full text and tool input from legacy view items through their original
  view owner, including items whose IDs also match the history reference format.
- Reduce Windows daemon startup time by requesting only the CIM property
  needed to verify the current boot for interrupted-exit recovery.
- Remove abandoned daemon publication files in bounded idle rounds after
  the Host is ready. Preserve files owned by live or unverified processes.
- Reuse a running shared Host whose runtime build fingerprint matches the
  client even when the SDK is installed at a different path. Packaged
  manifests are compared without npm scripts, keywords or bundleDependencies;
  different builds and dependency changes are still refused.
- Recover interrupted Host exits from verified containment evidence. Windows
  crash reentry requires the exact owner generations to have ended with an
  empty Job or a verified reboot; original exit receipts and unknown
  cleanup/execution outcomes are preserved, and the management wire admits
  the Windows Job and boot identities this evidence carries.
- Recover from context-capacity errors with bounded reads, adaptive compaction
  budgets and strict complete-summary parsing. Retain original tool evidence
  and report capacity failure instead of leaving execution silently stalled.
- Keep a page of oversized original input unread when capacity admission
  replaces its read result with a preview, so the model reads it again
  before acting.
- Settle independent Actor Runs only after the exact Turn's terminal state is
  durable. Reconcile both crash windows without replaying completed execution;
  preserve cancellation, unknown outcomes and close/ownership boundaries.
- Lock Session work mode after the first accepted root Run, preserving the lock
  through independent Actor settlement, checkpoint recovery and later idle time.
- Preserve the admitted effective mode of verified legacy generation recovery
  across fresh authority binding without rewriting Session mode or lock facts.
  Reject contradictory persisted modes and new-format recovery mismatches.
- Include the audited Windows program resource in native tar/zip release
  archives as well as npm packages.
- **Artifacts — DOCX visual review**: when the host supplies a LibreOffice
  executable, DOCX render now converts through it by default (Writer PDF
  export → PDF.js) with evidence still bound to the DOCX source hash; the
  lightweight renderer stays the fallback, explains what it does not compute
  (fields, table of contents, Word/WPS pagination), and returns structured
  `docx-render-failed` instead of throwing on documents it cannot lay out.
  The render tool description and `artifact-review` skill no longer state that
  the converter applies only to PPTX.
- **Artifacts — Windows LibreOffice hang**: a configured `soffice.exe` now runs
  through its console twin `soffice.com`; the GUI launcher blocked on CLI calls
  until the 90 s timeout (also affected PPTX conversion). Conversion leaves
  only PNG evidence in the render directory.
- **LLM — image placeholders**: when a provider or model cannot accept images,
  the text placeholder explicitly marks visual properties of the image as
  unverified. Coding prompt-cache diagnostics reuse the exported constants.

---

## [0.7.97-beta.2] - 2026-11-04

Second beta of the v0.7.97 line: Script execution reliability hardening —
VM call paths expose complete collision-safe tool aliases beside original
names, typed program data carries normalized read windows and trusted
structured JSON, and duplicate model output is projected only when the
original receipt stays fully readable. Native tool names are encoded at the
Anthropic-compatible wire boundary and restore canonical identity, arguments,
permissions and deltas; an isolated optional sourceContent view preserves
original content beside display output and JSON data, and Host tools may
declare outputSchema served on demand through `mcp_describe` without
enlarging default menus; missing Node globals gain bounded contextual
guidance without displacing original QuickJS error JSON, settled receipts or
authorized tool aliases. Shared Host recovery hardens: promoted observers
refresh, owner-bound pending input recovery is preserved with idempotent
withdrawal receipts, proven dead history locks are reclaimed, and trusted
Agent mode is enforced before execution; Host-owned repo diagnostics/prewarm
and durable Workflow finalization with physical task draining, protected
project references and precise cleanup retry land. Bounded real-model
validation records Script model-facing reliability as recommend-iterate
without efficiency or general intelligence claims. Every v0.7.96 stable and
v0.7.97-alpha.1 through beta.1 contract is retained. npm publication remains
a manual maintainer action.

### Fixed

- Harden shared Host recovery and Script lifecycle: refresh promoted
  observers, preserve owner-bound pending input recovery with persistent
  idempotent withdrawal receipts, reclaim proven dead history locks, enforce
  trusted Agent mode before execution, and add Host-owned repo
  diagnostics/prewarm plus durable Workflow finalization with physical task
  draining, protected project references and precise cleanup retry.
- Expose complete VM call paths with collision-safe aliases beside original
  tool names; carry normalized read windows and trusted structured JSON
  without parsing presentation, projecting duplicate model output only while
  full receipts and original readback stay readable.
- Encode native tool names at the Anthropic-compatible wire boundary and
  restore canonical identity, arguments, permissions, deltas and opaque
  history; validate effective forced names against the current canonical
  menu and document async helper lifetime in the Script code contract.
- Keep an isolated optional sourceContent view beside display content and
  JSON data through Script receipts and original-result readers; serve
  optional Host outputSchema registration through IPC and `mcp_describe`
  on-demand output contracts without enlarging default menus or adding
  result validators.
- Re-audit the CLI startup bundle budget from 5056 kB to 5064 kB (5 MiB minus
  56 KiB): the Script reliability additions end the five-native release build
  about 2 kB past the former 64 KiB headroom; audited program data stays in
  packaged resources and no trimming behavior changes.
- Keep the structured display section inside the capacity guard: deep-but-valid
  provider DTOs no longer fail the whole render when local stringify/clone
  budgets overflow — original tool evidence is retained with the same optional
  projection warning, and the pilot tests probe the local clone capacity
  instead of assuming one fixed stack depth.
- Append bounded runtime and receipt guidance only for exact missing Node
  globals, preserving original QuickJS error JSON, settled receipts and
  authorized tool aliases without reading guest globals, displacing original
  evidence or replaying effects.

---

## [0.7.97-beta.1] - 2026-11-02

First beta of the v0.7.97 line: Space-facing Host execution and Session
seams complete — Main-owned capability-gated default Skills and
consumption-time execution bindings select committed expert/connector state
with fresh credential/tool leases at actual Product input consumption, and
Quick Ask promotes Sessions through Host-owned revision checks with durable
request-ID reconciliation while preserving the original Session and history.
Plain redirect Run boundaries persist apart from legacy explicit Skill queues
and survive cold recovery with strict missing-method rejection; Main bindings
resolve before steer authority and retain the active Run's principal and
lease boundaries. Every core configuration update publishes atomically under
the shared lock — old bytes stay on failed writes, damaged provider
collections are rejected before mutation, configuration errors stay free of
secrets, and Windows reader-denied replacements retry within the same staged
file and write lock. The complete daemon schema ships as packaged data inside
the npm inventory while the CLI keeps its size budget; owner-local temporary
Run results stay awaitable after Host Session cleanup. Windows protected
paths retain lexical and physical short-name fences with credential staging
DACLs replaced without broad grants. Bare `resume` discovery paints immediate
`Finding sessions` feedback without extra startup work. Every v0.7.96 stable
and v0.7.97-alpha.1 through alpha.12 contract is retained. npm publication
remains a manual maintainer action.

### Added

- Add capability-gated Main default Skills and execution-binding resolvers for
  committed expert/connector selection at actual Product input consumption;
  retain original recovery bindings with fresh credential/tool leases.
- Add Host-owned, revision-checked Session promotion with durable request-ID
  reconciliation for Quick Ask, preserving the original Session and history.

### Fixed

- Distinguish plain redirect Run boundaries from legacy explicit Skill queues,
  retaining that intent through cold recovery without weakening missing-method
  rejection or changing the original input, principal, or authority.
- Resolve Main bindings before checking steer authority, retaining the active
  Run's principal and lease boundaries; preserve explicit method identity for
  redirects, including conservative recovery of older null-marked queue records.
- Publish every core configuration update under the existing shared lock with
  atomic replacement; retain old bytes on failed writes, reject damaged saved
  provider collections before mutation, and keep configuration errors free of secrets.
  Bound Windows reader-denied replacements to the same staged file and write
  lock, retaining the old configuration on permanent denial.
- Preserve rejected queued inputs and explicit Skill identity; retain prepared
  Skill admission context without replaying hooks or adopting changed policies
  during checkpoint recovery. New execution intent requires a compatible Host.
- Generate the complete daemon schema as packaged data, preserving the existing
  CLI size budget and release workflow matrix/trigger behavior.
- Keep owner-local temporary Run results awaitable after Host Session cleanup;
  include generated protocol data in the actual npm package inventory.

- Preserve lexical and physical protected paths across Windows short names;
  keep missing SSH identities excluded and native cache anchors free of reparse
  aliases. Replace credential staging DACLs without retaining explicit broad
  grants. Preserve Undo's native identity and CAS fences while correcting
  canonical test fixtures and retaining failed sandbox bootstrap diagnostics.
- Paint `Finding sessions` startup feedback while bare-resume discovery scans
  sessions and clear it before the picker or empty-list notice, without adding
  file reads, workers, rebuilds or other startup work to the loading path.

---

## [0.7.97-alpha.12] - 2026-11-01

Twelfth alpha of the v0.7.97 line: public product execution converges on the
independent shared Host with retired embedded/default construction, inline
owner switching and function-based external-agent Hosts, plus abandoned-owner
policy migration with a one-way fence; FEATURE_302 lands native
provider/OAuth credential parity across the Responses transport, ordered
history, native cloud protocols, Mistral Pi, native media classification,
shared file credentials and hidden API-key setup; Claude 5.5 history fragments
and per-message effort controls join the LLM layer; and the 2026-11-01
full-chain audit's Windows recovery, credential and permission hardening
ships. Every v0.7.96 stable and v0.7.97-alpha.1 through alpha.11 contract is
retained. npm publication remains a manual maintainer action.

### Changed

- Store execution statistics in append-only, Session-root-scoped journals;
  retain legacy projections and expire pagination cursors after projection
  recovery. Keep unknown outcomes non-authoritative for execution.
- Load optional Node CLI auth, doctor, storage maintenance and one-shot
  components on demand within the existing size reserve; standalone binaries
  embed those components and public SDK entry points remain unchanged.
- Add native Claude 5.5 history fragments, ordered thinking/tool blocks,
  inline tool/system updates and per-message effort controls. Preserve
  admitted images across restore and keep cache policy out of tool arguments.

- Converge public Runtime ownership on the independent shared Host. Retire
  embedded/default construction, inline owner switching and function-based
  in-process external-agent Hosts. Keep the explicit daemon launcher and its
  new-owner policy bootstrap; independent libraries remain usable.
- Migrate eligible abandoned owner policies under profile and real Session-root
  ownership checks. Persist a one-way policy that verified old readers reject,
  preventing inline rollback after Host idle exit. Live/unknown owners and
  unsafe Run recovery remain protected; old private unfenced writers must stop
  and upgrade before sharing data. See the SDK migration guide for breaking
  API and downgrade limits.

### Fixed

- Refresh rejected OAuth credential generations through the existing broker
  without replaying the failed request or changing the selected account.
  Preserve trusted account identity across refresh and fence revoked leases.
- Publish migration/OAuth/storage lock owners completely; add explicit local
  inspection, retained backups, repair fences and separately attested recovery
  for supported damaged ledgers/snapshots and unidentified historical locks.
- Prevent ambient Anthropic SDK headers from replacing the selected credential;
  keep unsupported Claude sampling/prefill and hook effort overrides off wire.
- Preserve explicit non-retryable provider facts through returned child
  failures while retaining configured fallback for transient HTTP failures.
- Prevent terminal quota, authentication and explicitly non-retryable child
  failures from triggering cross-provider fallback. Diagnose retained Session
  writer locks and lock-record syntax without disclosing owner fields or
  reclaiming unknown ownership; add a Windows streaming-history PTY CI gate.
- Keep help, version and read-only doctor available with corrupt configuration;
  retain execution/write fencing and diagnose exact lock locations without
  exposing config contents or following directory aliases.
- Pin Windows CLI-provider child birth identities through delayed exit events
  and retain captured descendants across intermediate-parent exit.
- Preserve explicit SDK Skill catalogs, including empty overrides, across SA/AMA
  learned bindings and compaction. Keep the stricter CLI size reserve using an
  audited, lazily assembled broker program resource with identical emitted bytes.

- Restore AMA Root learned Skill admission and owned finalization; explicit SDK
  Skill calls now settle the existing policy and hooks without a model request.
  Keep empty learned stores off foreground initialization and discover protected
  formal names when a review actually commits a Skill.
- Correct verified model ceilings, generic Skill aliases, cache pricing and Kimi
  cache-write usage; retain default output budgets, fixed IDs and account choices.
  Project unsupported historical images explicitly without rewriting history.
- Derive SDK build/type entries from package exports and compile published examples.
  Share current Runtime guardrail facts while retaining independent minimums.
  Add explicit storage-capacity inspection and isolate cleanup state by directory.
- Discover Windows source regressions automatically and retain the native OS gate.
  Publish complete config/Host lock records, recover verified dead owners without
  TTL stealing, and retry completed migration/release cleanup. Config and extension
  publication failures retain original bytes, including legacy credential fields.
- Isolate corrupt execution statistics, pending inputs and agent event ledgers
  without replaying unknown effects or discarding queued intent. Retry failed CLI
  credential bootstrap and load linked OAuth registrations only when selected;
  preserve profile/account binding, revocation and Host replacement fences.
- Reject unreadable or invalid existing core configuration in CLI and SDK
  execution instead of selecting default credentials. Retain the original bytes,
  permit first-use missing configuration, and retry after explicit repair.
- Prevent native Anthropic API-key requests from inheriting ambient Bearer auth,
  and omit unsigned foreign thinking on native Anthropic OAuth tool history.
  Constrain SDK shell prefix fallback and protect governed Memory mutation at
  sandbox and obvious direct Host targets. Plan recovery names the actual
  `exit_plan_mode` approval flow.
- Ship configuration templates, static prompts and audited native scripts in standalone
  archives; load the byte-identical native programs lazily within the CLI budget.

- Resolve explicit and queued Skill references against the executing Host's
  config home, keeping separate Hosts' user Skills and registries isolated.
- Keep admitted Skill catalogs available under Markdown Agent and SDK profile instructions across Solo, Adaptive and public Runner entries; reuse the bounded catalog formatter for Runtime bindings while preserving complete caller prompt overrides and pinned authorization.
- Restore already-authorized tool evidence to the next model request when an actual Host/guardrail refusal or failed read makes its saved preview unrecoverable; retain read denials and Run isolation. Unknown Skill errors no longer enumerate hidden or budget-omitted registry entries.
- Preserve complete MCP/tool results inline when active Skill restrictions or read hooks could block recovery, without speculative hook execution or permission bypasses.
- Discover project `.agents/skills` and nested Skill collections with native-source precedence, support-directory boundaries and cycle protection; report shadowed sources and bound model Skill catalogs with visible shortening/omission diagnostics.
- Stabilize executor registration revision fingerprints using normalized JSON
  content, including persisted and rediscovered registrations.
- Distinguish POSIX sandbox dependency, interpreter and seccomp diagnostics while
  preserving authorized once-only host fallback and its actual isolation state.
- Put standalone Windows Shell commands and environment probes behind a registered
  Job gate. Verify descendant drain before retiring recovery records; fail cleanup
  acceptance instead of only warning when verification is unavailable.
- Compare checkpoint write times at millisecond precision so a filesystem's
  fractional timestamp cannot discard fresh recovery state as future-dated.
- Drain admitted Session view and item reads before Host-owner disposal completes,
  preventing released reads from recreating storage indexes after shutdown.

- Give Partner the selected generic Agent surface without persona-based restrictions.
  Evaluate explicit policies against the Host catalog, retain metadata ceilings across
  native/MCP/child routes, and keep allowed Actor lease calls working. Persist and
  expose actual executable/model tool scopes, including after Host restart.
  Repeated root recovery preserves original tool ceilings, persona and verification
  while intersecting fresh authority; arbitrary callbacks still require rebinding.

- Support Partner on the unified Host through trusted Main execution-profile
  snapshots, intersecting Agent mode with existing profile/tool/lease ceilings.
  Expose actual Run workMode and honor extension activeTools in effective scope;
  keep standalone profile compatibility and specialist child declarations.
- Preserve Actor checkpoint followup across daemon IPC and restart, and route
  SA Script through its managed executor. Apply live plan effort to actual
  Provider requests as well as the view.
- Keep numeric token configuration typed, capture saved output/cache/LSP/tier
  defaults for new Runs, and expose per-field application boundaries. Clearing
  defaults cannot revive old bootstrap projections or remove external env values;
  older Hosts retain unknown application support.
- Refresh `kodax_manual` topic guidance for retired verification/journal paths,
  work modes, original tool results, token estimates, task reports, question
  deadlines, Skill policy and sandbox readiness. Exact query IDs/aliases now
  take precedence over keyword ranking, preserving custom SDK manual topics.
- Keep trusted-text, POSIX sandbox and storage-repair test fixtures on
  canonical temporary roots so macOS runner paths under the `/var` symbolic
  link satisfy the hardened agent-home and filesystem-alias fences.

---

## [0.7.97-alpha.11] - 2026-10-29

### Added

- Add explicit Agent, Coding and experimental Script work modes through the
  CLI, interactive `/work-mode` command and managed SDK/Session paths. Coding
  remains the default. Script executes supported leaf tools through the existing
  permission and receipt boundaries; SDK profiles and specialist agents retain
  their declared capabilities.

- Refresh Ark, MiMo and MiniMax model catalogs and their reasoning/capacity
  metadata. Provider-specific mappings and validation limits are documented in
  the provider configuration guide.

### Fixed

- Run release builds alongside full CI while retaining all publication gates;
  move the complete serial Node 20 system suite to its own runner, validate
  archives before lengthy Electron checks, and bound bundle/archive execution
  with retained failure evidence. Ordinary branch pushes still do not trigger CI.
- Preserve the Windows PowerShell module search path in isolated archive tests,
  avoiding stalled OS containment probes. Reject unverified supervised Hosts
  before publishing incomplete capabilities and a misleading upgrade error.

- Align current SDK, Client, design and user documentation with post-alpha.10
  work modes, question deadlines, saved tool originals, structured task reports
  and streaming token estimates; retain historical release/validation limits.

- Preserve non-interactive question outcomes through the REPL client and reject
  client-supplied timeout answers before daemon submission; the Host owns deadlines.
- Constrain Skill `Bash(pattern)` rules to a single parsed command, preventing
  wildcard matches from admitting additional shell statements, pipelines,
  redirects or command substitutions. Bare Bash and absent Skill restrictions
  continue through normal Host authorization.
- Correct Windows stale-process recovery startup overhead and history browsing
  cursor resynchronization; validate sandbox filesystem capabilities at startup.
  Historical intermittent first-read latency remains under investigation.
- Display estimated tokens consistently across model streaming progress surfaces.

- Project existing task-result metadata into Product live views and recovered
  history with explicit source, task identity, terminal/unknown status and
  Markdown report bodies. Preserve multi-report order, literal report content,
  existing full-body reads and raw canonical envelopes; decode only explicitly
  sourced legacy deliveries and keep child failures separate from root Provider
  errors. Deduplicate only identified task-message mirrors; preserve independent
  same-text notices and ambiguous old UI records during history restoration.

- Keep Skill discovery rooted at the repository when the SDK runs from a
  subdirectory, synchronize catalogs with loader availability in SA/AMA, and
  invalidate stale bodies across rediscovery and in-flight reads. Model loads
  now apply the existing Skill action policies, lifecycle hooks and model
  preference, retaining Host authorization and safe multi-Skill composition.

- Preserve complete MCP tool output behind explicit SDK `part: 'original'`
  reads, including daemon IPC and Host restart, while retaining existing preview
  offsets. Keep results inline when recovery cannot be read, improve long JSON
  previews, and stop Session-local automatic cleanup from deleting shared output
  artifacts. Add simulated-provider/MCP E2E coverage against the built SDK.

---

## [0.7.97-alpha.10] - 2026-10-27

Tenth alpha of the v0.7.97 line: live context-capacity recovery reaches
durable generation boundaries — checkpointed Runs and task trees resume
after Host restart with fresh scoped authority, Kimi K3.1 routes join the
provider registry with full effort coverage, and AskUser interactions gain
answer-aware policies with explicit skip semantics. Every v0.7.96 stable
and v0.7.97-alpha.1 through alpha.9 contract is retained. npm publication
remains a manual maintainer action.

### Added

- Forward actual Host initialization phases through the existing SDK startup callback and CLI indicator, including MCP prewarm and task recovery; reuse bounded bootstrap-log observation without extra readiness probes or waits.
- Kimi K3.1 provider routes: all seven user effort levels map through the Anthropic-compatible endpoint exactly like the official Kimi client (explicit thinking enablement plus output_config effort), with live subscription results, inconclusive high self-reports, and the public account balance limitation documented.

### Fixed

- Repair bundled Skill shell declarations against the full-command glob contract while retaining Host authorization; make Git/TDD discoverable, separate tests-only and Skill creation/packaging/evaluation flows, and align visual preparation and unverified fallbacks. Skill Creator helpers now resolve public Skill SDK exports in installed tarballs and create fresh description-loop workspaces; semantic-screening output no longer implies observed model selection.
- Classify trusted Skill loading and policy restoration failures as local execution failures with stable codes and path-safe Skill messages; preserve the facts through Runtime persistence, daemon IPC and Product Client outcomes without weakening trusted reloads or changing Provider error classification.
- Resume checkpointed Runs and task trees after Host restart: original history, tool receipts, pending input intent and iteration budgets are preserved across independent child and Host recovery; scoped authority rebinds freshly, suspended worktrees stay protected, and bounded verbatim constraint memory retains oversized requests (Issue 322 follow-up).
- Converge client exit recovery without rewriting unknown outcomes: startup readiness is separated from historical client cleanup acknowledgements, exact Host/process/Job shutdown evidence is reverified, referenced outcomes are retained with late cleanup results preserved, and old exit requests can no longer fence or stop replacement Hosts.
- Preserve non-interactive question settlement in one-shot CLI: report normal `unanswered/non_interactive` results without default answers or Run interruption, retain MCP protocol cancellation and independent permission rejection, and update the adjacent regression assertions.
- Close adjacent question/restart regressions: retain checkpoints on unanswered recovery prompts, cancel unanswered MCP confirmation/URL requests, preserve UI callback errors through the SDK MCP bridge for protocol cancellation, surface ordinary prompt callback errors without overriding prior settlements, scope client Stop intent to its exact Run, and persist thread concurrency limits. Expose the existing new-Host question deadline through the Product launcher; repair classic assertions and capacity-test cleanup.
- Honor a partially delivered durable Session Stop during Root/Actor generation recovery; its original request can finish through verified dead-owner checkpoint Stop takeover, while later Runs remain outside the old frontier.

- Preserve prior summary failures when an irreducibly oversized user input
  needs request-only degradation (Issue 322). Single-agent and managed
  compaction no longer reset the breaker on an oversized partial result;
  the single-agent capacity-error branch also retains its prior count.
  Ordinary failures still accumulate, successful relief still rearms the
  breaker, and oversized inputs retain their bounded recovery attempt. String
  and mixed text/image user messages share this behavior; images and tool
  receipts cannot independently qualify as irreducible user text.

- Extend live context-capacity recovery with retrievable older assistant history,
  cumulative request-only user-text paging (including mixed image messages),
  budgeted runtime provenance, small-window safety accounting, and emergency
  schema discovery through the existing tool bridge. Preserve protected tools,
  canonical user messages, and completed execution receipts; paging requires an
  authorized read capability and readable saved artifacts.
- Retry rejected generations only after measured request reduction (at most four
  recovery retries). A Host can save the transcript and wait in `recovering`, then
  continue the same execution when model settings change or corrective input arrives.
  Stop cancels the wait; the independent SDK keeps typed failure semantics unless
  its caller supplies the recovery callback. Automatic continuation after Host death
  or expired credential authority is not included.
- Retry transient context-history and artifact I/O with cancellable backoff. Read
  back a failed save acknowledgement before retrying, preserving newer metadata
  and avoiding duplicate history transactions; permission failures still surface.

- Keep the natural-eval fixture's `npm test` working on staged Node installs by
  allowing reads of an npm CLI installed outside the binary directory, and
  canonicalize the native test fixture root so hosted-runner 8.3 temp paths
  (`RUNNER~1`) are not rejected by the native path policy.
- Keep eval dump directories and unrelated `kodax-eval-*` directories out of orphan
  worktree cleanup. Require a worktree gitfile and successful Git-owned removal;
  isolate the cleanup regression from the shared system temporary directory.
- AskUser questions wait indefinitely by default (timeout 0) and support explicit skip; skip and Host timeout return an `unanswered` result with its reason instead of cancelling the Run, defaults are never submitted automatically, and only Stop interrupts. Permission prompts keep their five-minute default; both accept 0 to disable their timer. MCP reverse elicitation and the client plane follow the same policy.
- Close the A2A server task store when agent-card validation fails during
  construction, so a rejected server no longer leaks its data-dir lock handle;
  on Windows the leaked handle kept the data dir undeletable (`ENOTEMPTY`)
  for the life of the process.
- Deliver observation handoff events to event-stream observers. Daemon
  `session.observe` subscribers never read the snapshot, so events published
  while the snapshot materialized were silently deduplicated away whenever the
  snapshot's seq raced past them — a late `run.failed` could be lost forever.
  Snapshot consumers keep the existing no-duplicates handoff contract.

---

## [0.7.97-alpha.9] - 2026-10-19

Ninth alpha of the v0.7.97 line: shared Host Run inspection checks Session
admission through canonical identity metadata instead of loading complete
historical transcripts, so a readable metadata header with an unreadable
body (for example a Windows ERROR_CRC surfacing as EIO) no longer blocks
unrelated Run listing, daemon inspection, or idle-exit inspection; admission
reuse is fenced to initialized Actor controllers so live persistence,
trailing saves, and `protected` exit receipts for other clients' work are
preserved. Every
v0.7.96 stable and v0.7.97-alpha.1 through alpha.8 contract is retained.
npm publication remains a manual maintainer action.

### Fixed

- Shared Host Run inspection now checks Session admission through canonical identity metadata instead of loading complete historical transcripts. A readable metadata header with an unreadable body no longer blocks unrelated Run listing, daemon inspection, or idle-exit inspection. Unreadable metadata still fails closed, active/unknown Runs and Actor turns still block exit, and explicitly opening the affected Session still reports its read error.
- Shared Host Run listing and inspection reuse Session admission only for initialized Actor controllers that still hold their owner fence, matching Actor preflight. This avoids racing live persistence, including trailing saves after Run completion, preserves `protected` exit receipts for other clients' work, and retains strict canonical metadata checks for unclaimed Sessions and after controller ownership is released.

---

## [0.7.97-alpha.8] - 2026-10-18

Eighth alpha of the v0.7.97 line: the Artifact SDK ships inside the single
main package — `@kodax-ai/kodax` gains `/artifacts`, `/artifacts/client`,
`/artifacts/runtime` and `/artifacts/kodax` subpath exports while the
workspace module turns private, its pinned dependencies declare in the root
package, and the declared Node floor advances to 20.16. Every v0.7.96
stable and v0.7.97-alpha.1 through alpha.7 contract is retained. npm
publication remains a manual maintainer action.

### Changed

- Single-package Artifact distribution: the main tarball stages the existing module/worker/resource layout under `dist/artifacts/`, the tarball audit validates every export/entry/dependency, the Release workflow runs an installed-package Artifact gate, and `release.mjs` rejects a separate `--artifacts` publication. There is no separate `@kodax-ai/artifacts` npm package. Core startup stays free of renderer loading and probes.

---

## [0.7.97-alpha.7] - 2026-10-16

Seventh alpha of the v0.7.97 line: shared-Session Host ownership resolves
across daemon profiles — launchers wait for a starting owner's verified
descriptor within the original startup deadline, reuse compatible Hosts
without restarting work, and permit only a guarded same-build orphan-exit
policy refresh — daemon startup and connection timeouts surface as
structured, retryable failures, idle interactive Hosts retire after a
bounded 30-second lifetime while explicit daemon/A2A service owners are
retained, and Windows SDK attachment reads targeted exact identities within
the original startup controls (Space #222). Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.6 contract is retained. npm publication
remains a manual maintainer action.

### Fixed

- Space Issue 222 CI regression: use one conservative process-liveness check for shared storage discovery, daemon health and verified exit, recognizing unreaped Linux zombies while retaining PID generation checks. Release temporary attachments and rediscover current ownership on bounded startup-only retries within the original deadline and cancellation signal; never replay accepted input or tool work. Gate the original crash cases and deterministic zombie/owner-handoff regressions on Linux Node 20/22 before release.
- Bound Windows startup cleanup of unverifiable historical child records: the automatic historical sweep keeps incomplete Run trees `unknown` instead of launching a PowerShell termination helper per unverified record — a helper storm that invalidated the shared process snapshot and made startup cost grow with history (24-record fixture: 11,069ms and 48 helpers before, 10ms and none after). Exact-handle Run recovery and verified live-descendant cleanup are preserved.
- Bound Windows SDK attachment work: fresh PID identity checks read targeted exact FILETIME identities instead of repeatedly scanning the full process table, initial Job ownership evidence is collected together, and the original startup deadline passes through readiness and attachment — expired startup stays an expired failure instead of misclassifying the launcher's own new Host as a competitor (nine isolated same-CPU callers reproduced the timeout and now pass without budget increases). Readiness keeps verified-owner status fresh after authenticated OS inspection, checks deadline/cancellation after final owner/build validation, and aborts pending socket/supervisor readiness through existing cleanup paths; discovery that has crossed its boundary no longer opens attachment leases, and the idle inspection cancels when clients attach.
- Recognize a starting daemon as an existing owner: a concurrent CLI start while initial A2A reconciliation holds the fence before `daemon.json` exists now reports `already_running` against the actual PID/runtimeId instead of claiming a second `started: true` Host.
- Retire idle interactive Hosts after the accepted 30-second CLI idle lifetime while retaining explicit services: daemon `start` and A2A-serving owners stay in place, explicit/service retention is authenticated separately from default SDK persistence, conflicting orphan-exit requirements are rejected before shutdown, persistent intent survives rebuild refresh, and configured services are re-evaluated in the replacement Host. Idle exit is fenced on pending memory/managed-task maintenance and unknown legacy startup intent; tracked background work blocks automatic idle exit (including the final draining check) without breaking cancellable explicit shutdown, review or compaction contracts; startup admission uses authenticated read-only checks off idle preflight scans without scanning Session history before any real client.
- Drain a Run queued after its predecessor finishes: admission can retain its queued decision across asynchronous journal binding while the active predecessor completes and drains an empty queue; the existing guarded drain now wakes after queue publication so the queued Run starts exactly once instead of stranding.
- Keep the preceding turn visible when submitting a new query in a restored Session with legacy display checkpoints. The Host retains its bounded 150-item tail instead of advancing to the next query and collapsing the entire view to the new input; canonical history, full-item reads and input/tool identities are preserved.
- Keep saved history readable when its final tool call has no result yet: reaching the end of a valid cached revision no longer reports a history-change conflict. Preserve canonical tool timestamps across observed and paged history, and show the session banner only at the beginning of saved history while browsing ordinary chat, avoiding banner flashes at intermediate page boundaries.
- Space Issue 222: resolve the daemon that owns the canonical Session directory across profiles before startup, and recheck ownership if a peer wins during bootstrap. Wait for a starting owner's descriptor within the original startup deadline and cancellation signal. Reuse compatible Hosts without restarting work. Permit guarded same-build orphan-exit policy refresh, retaining active-work preflight, exact owner identity and process-exit verification. Publish structured owner/profile and upgrade blocker diagnostics; mark transient blockers retryable.
- Add bundled real-process shared-Host recovery to the continuous `test:bundle` gate.

---

## [0.7.97-alpha.6] - 2026-10-15

Sixth alpha of the v0.7.97 line: shared-Host startup runs historical child
recovery once under the owner fences and projects canonical Actor metadata
during preflight, and `kodax -r`/Host/SDK Session lists order by genuine
recent message activity with an optional `lastMessageAt`. New REPL Sessions
stay Host-local drafts until their first accepted input is saved (Issue 368),
restored views preserve user image attachments, and concurrent resume
launchers recover from transient inspection conflicts while refreshing an
older Host (Issue 369). Every v0.7.96 stable and v0.7.97-alpha.1 through
alpha.5 contract is retained. npm publication remains a manual maintainer
action.

### Fixed

- Retry transient initialization and read-only inspection failures during concurrent CLI/SDK Host refresh after releasing temporary clients. Account for slow preflight duration in contention backoff, retain the original deadline, and never replay shutdown or business requests (Issue 369).
- Avoid repeated historical process sweeps during shared-Host startup and exit. Recover under the Host/storage owner fences, retain exact local-child final cleanup, batch Windows identity observations, and read canonical Actor metadata for preflight without materializing Session transcripts.
- Order `kodax -r`, Host and SDK Session lists by genuine recent message activity. Preserve creation time, compaction/fork provenance and metadata-only writes; expose optional `lastMessageAt`, retain creation-based `before`, and continue new cursors after anchor deletion or activity changes.
- Keep new REPL Sessions as Host-local drafts until the first accepted user input is saved. Preserve draft settings and Actor CAS in memory, avoid empty history records after exit or rejected input, and persist settings on admission. CLI requires `sessionDrafts:1`; explicit durable SDK creation keeps its existing semantics.
- Save initial draft inputs and settings before low-level Runs dispatch, preserve settings after restart, and reuse canonical inputs when retrying failed promotion instead of duplicating them.
- Declare `relationship_scan.depth` as an integer range from 1 to 3 for cross-protocol tool schema compatibility, preserving numeric inputs and stream completion checks.
- Preserve user image references when restoring canonical accepted inputs into the public Session view. Resolve attachments by the original inputId, retaining item identity, order and text, including repeated identical prompts with different images.

---

## [0.7.97-alpha.5] - 2026-10-13

Fifth alpha of the v0.7.97 line: FEATURE_301's unified Artifact SDK and
format backends ship — the `ArtifactExecutionPort` seam grows to nine
public operations with native PDF, exact PNG/JPEG/WebP/SVG, candidate DOCX
pagination, and local HTML/SMIL evidence over one execution port serving
independent Node and shared-Host clients — and busy daemon preflights are
bounded before redundant full state scans (Issue 367). Every v0.7.96
stable and v0.7.97-alpha.1 through alpha.4 contract is retained. npm
publication remains a manual maintainer action.

### Added

- Unified optional Artifact SDK (developed in `27d08788`): public
  `prepare` and `readEvidence`, native PDF, exact PNG and JPEG/WebP/SVG evidence,
  candidate DOCX pagination, local HTML loaded-view capture and SVG SMIL samples.
  The same execution port serves independent Node and existing shared-Host clients.

### Changed

- Artifact contracts use content formats, structured capabilities, file/surface
  provenance, kind-matched capture locators, PNG dimensions and paginated layout.
  These pre-release changes have no legacy aliases. Shared-Host image bytes use
  existing attachment reads; core startup does not load optional renderers.
- SDK, Client/Space integration, migration, architecture and feature documents
  distinguish source support from released packages and evidence readiness from
  visual approval. See [support and limits](docs/ARTIFACT_SDK.md).

### Fixed

- Mixed-size PDF viewport cropping, DOCX rendering without optional settings,
  cross-bundle admitted fixed-argv authority and Host tool image attachment delivery.
- Daemon preflight rejects known in-flight mutations before redundant full state
  scans, and reports the actual method/count using the existing shutdown fence
  (Issue 367). A mutation beginning during a read also stops further scans;
  busy work is never treated as safe to stop.

Validation: 16,589 tests passed, with package/bundle/native/type checks recorded
in the [regression guide](docs/test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md).
Natural-task GLM/DeepSeek smoke observed automatic image review, but full
repair/re-review/delivery has not passed all checks. Native DOCX fidelity and
model-facing schema gaps remain open; see [E2E evidence](docs/test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md#natural-task-observations-2026-10-13).

---

## [0.7.97-alpha.4] - 2026-10-12

Fourth alpha of the v0.7.97 line: FEATURE_301 adds the independent
`@kodax-ai/artifacts` package — PPTX authoring, bounded editing, and
current-file visual evidence through lightweight rendering (optional
LibreOffice/PDF conversion) — with an
optional managed KodaX adapter, and retires the out-of-band Sidecar
Verifier in favor of evidence-based in-run result review with the
`visual-review` builtin skill. Every v0.7.96 stable and
v0.7.97-alpha.1/alpha.2/alpha.3 contract is retained. npm publication
remains a manual maintainer action.

### Added

- `@kodax-ai/artifacts`: independent optional package for PPTX authoring,
  bounded editing, and current-file visual evidence; its optional KodaX
  bridge uses managed permissions, sandbox, and cancellation (FEATURE_301).
- Managed PPT review loop: native Office and autonomous non-Office PPT
  validation with rendered-page evidence and bounded edit cycles.
- `visual-review` builtin skill covering static images/charts, paginated
  documents/slides/sheets, interactive web/app/terminal/canvas/3D surfaces,
  and temporal video/animation results; missing capabilities and unchecked
  scope are reported honestly as unverified.

### Changed

- Main-agent result verification replaces the Sidecar Verifier (ADR
  2026-10-11): the main agent verifies each requested requirement with
  actual tool and rendered evidence before delivery, and an ordinary
  read-only child reviewer may contribute findings within the same Run.
  Retired: verifier execution, config, live callbacks, the synthetic
  revision producer, `/verifier-log`, and `KODAX_VERIFIER_*` diagnostics;
  persisted verifier history readers remain. Stall sidecar, Auto
  permission reviewer, Bash/sandbox policy, Actor waits, and Stop hooks
  are unchanged.
- Bundled skill discovery resolves the packaged `builtin` layout, and
  provider capability profiles carry the capability snapshot into managed
  task admission; the release audit now walks the runtime tarball
  (`audit-runtime-tarball.mjs`).
- Unified client startup progress: `connectKodaXClient` /
  `ensureKodaXClient` accept an `onStartupProgress` observer over the
  pure-data `ClientStartupProgress` contract (checking / starting /
  upgrading / connecting / ready, with waiting reasons
  `connected_clients`, `host_starting`, `host_stopping`). Observation is
  local, never awaited, and observer failures never change the startup
  result; the CLI drives its loading animation from the same notifications
  and stays responsive, and the REPL gains an optional `onBeforeRender` to
  clear the loading display before restoring prompts.

---

## [0.7.97-alpha.3] - 2026-10-10

Third alpha of the v0.7.97 line: trusted Main can now bound Product
Workflows. `authorizeExecution` may return a `workflowHostPolicy`
(`maxAgents`, `tokenBudget`) without registering credential or hostTools
leases; the Host capability moves to `productExecutionAuthorization:2`.
Ceilings bind to Product Runs including their Workflow children, Workflow
spawn slots are reserved across concurrent admissions, and output usage is
published only when every executed round reported it. Every v0.7.96
stable and v0.7.97-alpha.1/alpha.2 contract is retained. npm publication
remains a manual maintainer action.

### Added

- Trusted-Main Workflow ceilings: `workflowHostPolicy` (`maxAgents`,
  `tokenBudget`) on `RuntimeExecutionAuthorization`, accepted policy-only
  on `/client` inputs, queued consumes, and Skill/command/review derived
  Runs; rejected on independent Actor admissions; Host capability
  `productExecutionAuthorization:2`.
- Workflow `maxAgents` race safety: spawn slots are reserved synchronously
  across pending backend admissions, so concurrent requests cannot exceed
  the lifetime cap.
- Workflow output usage: finalized managed results carry aggregate
  input/output usage; `outputTokens` is published only when every executed
  round (including verification repair) reported its output usage.

### Changed

- Product Runs capture the Host `workflow.maxConcurrency` at start and use
  the Host-owned workflow-runs directory; the client adapter strips forged
  `workflowHostPolicy` fields from Product payloads.

### Fixed

- Terminal Memory review drains no longer reclaim an unavailable preferred
  job as backlog and steal startup recovery from the next Run (Issue 362).
- Clipboard helper input-pipe failures now enter the existing native/tmux/OSC
  52 fallback instead of crashing mouse copy-on-select (Issue 363).
- MCP stdio sends observe asynchronous write failures and report them through
  the awaited send and transport diagnostics; required initialization
  notifications cannot turn a failed connection into ready (Issue 364).
- Workflow child budgets retain all reported Provider fallback attempts and
  requests before a thrown attempt, including truncated continuations. Local
  accounting reuses normalized request facts, preserves Host observers, and
  keeps conservative totals when component usage is incomplete (Issue 365).
- The Host interrupt-fence and statistics fixtures wait for actual Provider entry, observe
  early Run termination, and retain a bounded cleanup window (Issue 366).

---

## [0.7.97-alpha.2] - 2026-10-10

Second alpha of the v0.7.97 line: completes the FEATURE_298 product seams
embedders need to run the client inside a trusted shell (Space). Execution
authorization moves to the trusted Main process, every provider wire request
carries its attribution, and full exits become verifiable. Every
v0.7.96 stable and v0.7.97-alpha.1 contract is retained. npm publication
remains a manual maintainer action.

### Added

- Trusted Main execution authorization: `connectKodaXClient` /
  `ensureKodaXClient` accept an `authorizeExecution(request, services)`
  callback that runs only in the trusted Main process (Host capability
  `productExecutionAuthorization:1`; older Hosts reject it instead of
  silently dropping bindings). It registers scoped credential and hostTools
  leases and attaches non-secret bindings per operation kind — input,
  command, review, agents_lean, tool, workflow, agent_spawn, agent_followup,
  and manual compaction. Queued consumes bind at consumption time, steers
  keep the target Run's authorization, redirects carry their own, and
  different authorizations never merge or widen.
- Provider request attribution: every provider wire request carries its
  execution identity and route so hosts and embedders can observe which
  authorization issued it.
- Client lifecycle and exit: `lifecycle.requestExit` settles client work and
  records durable exit receipts that `readKodaXClientExits` verifies after
  reconnect; full exits no longer rely on disconnect side effects.
- Host surfaces for embedders: an execution facts store and per-session
  statistics exposed through the daemon, and a bundled product-exit smoke
  joined the release gates.

---

## [0.7.97-alpha.1] - 2026-10-08

First alpha of the v0.7.97 line: FEATURE_298's unified product Host and
client contract. The interactive product pins to the independent Host, one
shared session contract carries data, control, and information semantics to
every consumer, and execution funnels through one prepared action. Every
v0.7.96 stable contract is retained. npm publication remains a manual
maintainer action.

### Added

- Shared product session contract and SDK entry: `KodaXProductClient`
  through `/client` exposes sessions, goals, notices, paged history reads,
  and Host-estimated token accounting to product consumers (T01, T09, T32).
- The interactive REPL pins to the independent Host: session-command
  mutations, `/compact`, `/goal`, full-text queue retention with atomic
  pull-back, prompt input artifacts, and canonical session writes route
  through the Host plane (T27, T34).
- Host-owned planes replace client-side reimplementations: queued inputs
  with batching and withdrawal (T06), steer/redirect/explicit-stop delivery
  with required target runs (T07), one permission authority (T14), skills
  preparation expanded at consumption (T37), declarative workflow start and
  control operations (T22), memory management (T36), per-session MCP
  persistence with typed catalogs (T12), A2A serving from bootstrap listen
  config (T21), agent registry and Actor collaboration (T30), invocations
  preparation over RPC for all interactive faces (T37), session derivation
  by fork or deterministic recovery seed (T10), lineage selection/labels/
  rewind (T11), and conservative legacy-run reads with event repair (T33).

### Fixed

- Preserve canonical history and ordinary browsing: complete canonical items
  restore before identity assignment, reverse wheel input routes from frozen
  windows, browse waiting is bounded and cancellable, partial pages keep the
  final answer after older tools, and quoted managed protocol markers no
  longer truncate ordinary assistant answers (Issues 344-349).
- Host command failures stay visible with their feedback, late observation
  cleanup keeps its diagnostics, and Host message counts drive `/new`.
- Frontmatter hooks execute on Linux: the default hook contract no longer
  pairs the bash contract with `/bin/sh`, which is dash on Debian/Ubuntu and
  rejected every hook at shell environment resolution (Issue 354).
- Crash recovery proceeds after a `SIGKILL`ed daemon on Linux: a zombie pid
  waiting for its parent to reap it is no longer classified as a live
  competing owner (Issue 355).
- Release validation hardened the interactive fixtures (CI static-output
  detection, learning-review request classification), raised the
  machine-relative long-line layout budget on CI evidence (Issues 356-358;
  358 remains open for profiling), and aligned the release binary provider
  smoke with Host-owned execution by seeding every provider's key env per
  probe.

---

## [0.7.96] - 2026-10-01

Stable release of the v0.7.96 line, finalizing the fourteen release
candidates: trusted text transactions and platform shell containment across
Windows, Linux, and macOS; Windows daemon lifecycle arbitration with
nonblocking uncertain Shell cleanup; turn-matched interrupted-Run recovery
across Runs; provable tool-history pairing and compaction-copy tracing;
macOS system Git preflight; provider authentication isolation; single-writer
Runtime transcript ownership in Ink sessions; and Windows NUL-ACE startup
recovery. CI runs inside the tag-triggered Release workflow. Every rc.14
contract is retained; open items remain tracked in `docs/KNOWN_ISSUES.md`.
npm publication remains a manual maintainer action.

---

## [0.7.96-rc.14] - 2026-10-01

Fourteenth release candidate of the v0.7.96 line: interrupted-Run recovery
reaches coding Runs and managed execution with budgeted turn-matched
records, tool-history pairing and compaction-copy tracing become provable,
Anthropic-compatible providers ignore inherited `ANTHROPIC_AUTH_TOKEN`, the
Ink host defers to the Runtime as the single transcript writer, and Windows
interactive startup re-verifies the NUL account ACE behind a current setup
marker after a reboot. CI now runs inside the tag-triggered Release
workflow instead of on branch pushes. Every rc.13 contract is retained. npm
publication remains a manual maintainer action.

### Fixed

- Interactive Windows startup verifies the live NUL sandbox-account grant
  before trusting the durable setup marker. Missing access enters the existing
  setup recovery boundary; installation omits historical read roots whose
  files disappeared. SDK/daemon startup and ordinary admission remain
  read-only and do not activate setup automatically (Issue 341).
- Windows sandbox unit tests provision mock-SID artifacts and remove recovery
  fixtures in a private temporary native cache, so they no longer interfere
  with live sandbox commands using the host's shared cache. The native
  provisioning suite still requires an ordinary host token (Issue 343).
- Tool-history validation pairs calls with results across the whole assistant
  scope, so an internal managed-run context message between them no longer
  strips both halves of the pair (Issue 340).
- Failed managed provider calls hand back the Runner transcript they received,
  not provider-normalized request copies, so compatibility cleanup never becomes
  persisted history.
- Conversation resolution restores active-path entries damaged by the old
  adjacent-only cleanup when a retained sibling chain reproduces the damage
  exactly; unproven cases stay ambiguous. The page cache version is bumped so
  existing v6 caches rebuild once.
- The next managed or coding Run of a Session receives a labelled, bounded,
  transient record of journaled progress from an earlier unfinished Run on the
  active branch: confirmed results, operations whose result is unknown, and
  unconfirmed excerpts of assistant text the Run streamed but never saved. The
  record is never saved and each part disappears once history contains it.
  Operations from every included Run take the size bound before any excerpt.
  Operations match history per turn, so a provider reusing a tool call id in a
  later turn no longer hides an earlier unfinished operation, and the source
  tracing also covers histories compacted again before this fix.
- Conversation resolution traces a compaction copy of a copy back to its first
  retained predecessor, so re-compacted history no longer shows the same
  message twice. When an older compaction boundary cannot be proven, history
  is truncated at that boundary and reported as `partial` with
  `compaction_history_truncated`, instead of flattening unproven regions into
  one conversation. The page cache version is bumped to 9.
- Anthropic-compatible providers no longer pick up an inherited
  `ANTHROPIC_AUTH_TOKEN`. The SDK sent it as a Bearer header next to the
  provider key, so gateways such as zhipu-coding and deepseek returned 401 and
  the Anthropic token reached a third-party endpoint. The native Anthropic
  provider is unchanged.
- Compare PowerShell-emitted native artifact and control-directory paths
  through long-form realpaths when the literal comparison disagrees.
  PowerShell's `GetFullPath` expands 8.3 path components, so a runner whose
  `TEMP` root uses a short name (`C:\Users\RUNNER~1\...`) made the private
  test native-artifact cache provisioning fail with an unexpected-path error
  even though the provisioner returned the canonical destination.
- The interactive REPL no longer forks a duplicate branch every round when a
  Runtime owns the Session. The host stops writing its own lineage. Storage
  reconciles host saves against the Runtime's durable lineage, and the host
  continues from the Runtime's entry ids. That fixes three problems:
  - The next host save no longer replaces the Runtime's branch.
  - A crash between the two writes no longer leaves a permanent fork.
  - A Run cancelled before it produced a result no longer clears the host's
    transcript copy.

### Changed

- CI runs through `workflow_call` or manual dispatch instead of branch pushes
  and pull requests. Tag and manually dispatched release builds run the full
  reusable CI workflow before their build matrix.

### Documentation

- Align the public SDK guide with read-only legacy history repair, partial
  compaction truncation, transient interrupted-Run recovery, and Runtime-owned
  transcript persistence. Document the CLI-only NUL recovery boundary and
  provider authentication isolation.
- Track unexpected interactive REPL exit as unresolved (Issue 342). Successful
  SDK concurrency and full-TTY trace replay do not resolve that failure.

---

## [0.7.96-rc.13] - 2026-09-29

Thirteenth release candidate of the v0.7.96 line: Runtime-owned managed
runs persist generated output at Runner commit boundaries so an interrupted
run keeps its transcript instead of losing it with a hung request. Every
rc.12 contract is retained. npm publication remains a manual maintainer
action.

### Fixed

- Runtime-owned managed runs persist generated assistant messages and tool results
  at Runner commit boundaries, before tools or subsequent provider calls can hang.
  Persist the current compacted transcript and queued-input identities; do not
  repeatedly save old input messages or change host-owned persistence timing.

---

## [0.7.96-rc.12] - 2026-09-28

Twelfth release candidate of the v0.7.96 line: uncertain Shell cleanup no
longer blocks conversations, Runner iteration progress becomes observable,
exhausted Actor children settle with honest structured results, and the test
toolchain upgrades to Vitest 4. Every rc.11 contract is retained. npm
publication remains a manual maintainer action.

### Fixed

- Return exhausted Shell cleanup diagnostics and partial output to the model
  without cancelling its Run. Keep unresolved process identities as deferred
  cleanup, allow successors and close, and accept queued input during Stop.
- Expose Root Runner iteration progress in Runtime live snapshots and structured
  Actor iteration progress in durable turn summaries/output. Values come from
  the executing Runner; the default managed Root (500) and native Actor child
  (200) thresholds are unchanged.
- Settle exhausted native Actor children as failed with terminationReason
  iteration_limit, preserving partial output, artifacts and structured results.
  Parent completion notifications include the reason. Exhaustion no longer runs
  a structured-output repair or workflow digest, and follow-up starts a fresh
  iteration count. Completion on the final permitted iteration remains successful.

### Changed

- Upgrade the test toolchain to Vitest 4.1.11 (with `@vitest/coverage-v8`
  4.1.11 and pinned vite 7.3.3/vite-node) and fflate ^0.8.3, which fixes a
  ZIP64 directory scan that never terminated when a compressed-size sentinel
  was present without the required `0x0001` extra field; skill archive
  regression coverage locks the fix in.

### Documentation

- Document the embedder-owned Electron `safeStorage` credential storage
  lifecycle: on Windows, the `Local State` encryption state must be preserved
  together with the ciphertext across cleanup, uninstall, reinstall, and
  profile migration, and an undecryptable existing client secret surfaces a
  terminal credential recovery error instead of a silent replacement.

---

## [0.7.96-rc.11] - 2026-09-23

Eleventh release candidate of the v0.7.96 line: SDK-owned background Git
calls on macOS preflight the system Git shim so a machine without usable
command-line developer tools no longer receives repeated Apple installation
prompts. Every rc.10 contract is retained. npm publication remains a manual
maintainer action.

### Fixed

- Preflight the macOS system Git shim before SDK-owned Git calls
  (`@kodax-ai/agent/runtime/macos-git`): the shared platform guard detects
  the known developer-tools-missing condition only (exit code 2,
  `DEVELOPER_DIR`-aware), caches probes with a bounded TTL, shares one probe
  across concurrent callers, and recovers after installation with no
  permanent disable state. Repo-intelligence, worktree, changed-diff,
  managed-task checkpoint, agent-adapter, worktree-sweep, session-snapshot,
  REPL helpers, and synchronous memory paths apply the guard while ordinary
  Git on `PATH`, independent Git installations, and arbitrary Bash/PTY
  commands remain unchanged (Issue 339). Worktree operations keep actionable
  errors; synchronous memory identity keeps its remote-based identity and
  local-path fallback rules. Native macOS on-device UI verification remains
  recommended on real hardware.

---

## [0.7.96-rc.10] - 2026-09-22

Tenth release candidate of the v0.7.96 line: Runtime shutdown now owns and
drains the background work it starts, Edits-mode text tools no longer reject
ordinary project files when a workspace root contains protected native state,
and the MCP image-validation cancellation fixture is stabilized. Every rc.9
contract is retained. npm publication remains a manual maintainer action.

### Fixed

- Drain owned managed terminal maintenance on Runtime close: the optional
  repo-intelligence/artifact maintenance factory is registered with its own
  Runtime before it can start, close stops accepting new optional maintenance
  and waits for existing owned work before releasing Actor, executor, and
  owner-liveness resources, so test workspaces are no longer held after
  `Runtime.close()` returns. Run completion, successor admission, and Stop
  stay independent of maintenance; shared repo caches are not cancelled.
- Own and settle memory work on shutdown: Runtime registers its memory
  setup/finalization IO and background review drains before execution; close
  refuses new work, cancels pending review requests, and awaits
  already-started work before releasing the owner. Managed execution finishes
  its required durable memory finalization before publishing completion, the
  classic finalizer owns learned-Skill outcome and binding-release IO, and
  branch-authority setup checks cancellation before prompt/Git work. A caller
  signal already aborted at entry settles as an interrupt terminal (defined
  `KodaXResult`, terminal `onComplete`) instead of a raw rejection, keeping
  the CAP-005-001b and CAP-086-003 contracts.
- Scope trusted text transaction cache protection to the authorized canonical
  target: Edits-mode `edit`/`write` no longer fail with `Runtime write policy
  targets protected native text state` for ordinary project files when a
  workspace root contains the protected native cache (for example a home
  root). Development artifact trust still checks every authorized write root,
  so a writable manifest cannot redefine trusted native bytes.

---

## [0.7.96-rc.9] - 2026-09-21

Ninth release candidate of the v0.7.96 line: Windows daemon startup trees
are reclaimed when a launcher dies before publication, contended daemon state
replacement retries only Windows EPERM, and Windows Runtime identity probes
gained structured, privacy-bounded lifecycle diagnostics. Every rc.8
contract is retained. npm publication remains a manual maintainer action.

### Fixed

- Arbitrate daemon publication against launcher loss with a one-shot startup
  handoff: unpublished daemon candidates and their Windows Job descendants are
  reclaimed, while published shared services and other clients' execution are
  preserved (Issue 337).
- Retry only Windows EPERM while atomically publishing the same flushed
  daemon state, under a bounded monotonic failure-path budget; permanent
  errors and staging cleanup are preserved and ownership ordering is
  unchanged, so concurrent JSON readers no longer break state replacement
  (Issue 338).
- Add structured Windows Runtime lifecycle diagnostics: `setKodaXDiagnosticSink`
  reports boot identity, Job membership, process snapshot, start identity, and
  exit-owner validation stages with bounded evidence and no commands,
  environment, output, or identity values; probes, retries, and checks are
  unchanged.

---

## [0.7.96-rc.8] - 2026-09-17

Eighth release candidate of the v0.7.96 line: custom OpenAI-compatible
reasoning is negotiated from `auto` with explicit-level fallback, timeout and
cancellation errors keep their redacted semantics across scoped credentials,
and KodaX's default `NODE_ENV` no longer leaks into user shell commands.
Every rc.7 contract is retained. npm publication remains a manual maintainer
action.

### Fixed

- Preserve native DOMException timeout/cancellation semantics, nested causes, and
  redacted error stacks across scoped Provider credentials. Keep typed timeouts
  recognizable through Provider wrapping and recovery even without timeout wording.
- Negotiate custom OpenAI-compatible reasoning from `auto` by default, lower rejected
  efforts without losing explicit disable intent, and reuse hard-rejection caches
  across streaming and non-streaming turns. Report requested/sent effort and fallback
  reasons to SDK hosts, retaining the original rejection across rate-limit retries;
  preserve and replay `reasoning` and structured `reasoning_details`.
- Keep KodaX's default `NODE_ENV` out of SDK user shell commands so `npm install`
  and `npm ci` no longer implicitly omit devDependencies. Preserve KodaX's own
  production mode and explicitly configured user environment values.

---

## [0.7.96-rc.7] - 2026-09-14

Seventh release candidate of the v0.7.96 line: successful writes return
eligible file outputs over A2A in both coding and managed execution. Every
rc.6 contract is retained. npm publication remains a manual maintainer
action.

### Fixed

- Return eligible A2A files from successful writes in both coding and managed execution,
  independently of conversation compaction and the memory artifact ledger. Preserve existing
  publication limits and legacy executors; recognize HTML/HTM outputs as `text/html`.

---

## [0.7.96-rc.6] - 2026-09-14

Sixth release candidate of the v0.7.96 line: Windows exit delays from
unresolved historical Shell records are reduced while unknown cleanup
outcomes and Run recovery evidence are preserved. Every rc.5 contract is
retained. npm publication remains a manual maintainer action.

### Fixed

- Reduce Windows exit delays from unresolved historical Shell records. Skip process-tree
  queries only when every retained target is definitively absent; preserve unknown cleanup
  outcomes and Run recovery evidence.
- Reuse the Windows termination process for its first post-termination snapshot. Retain
  exact process identity checks, fresh verification and retries when cleanup is uncertain.

---

## [0.7.96-rc.5] - 2026-09-14

Fifth release candidate of the v0.7.96 line: corrupt extracted images no
longer poison subsequent model requests (Issue 335), and residual native
request-content errors are diagnosed with an evidence-backed text-only
request. Every rc.4 contract is retained. npm publication remains a manual
maintainer action.

### Fixed

- Prevent corrupt extracted images from poisoning subsequent model requests (Issue 335).
  Prepare read/MCP image bytes at receipt and historical images at run admission; reuse them
  across Anthropic/OpenAI requests, retries and compaction without repeatedly reading files.
  Preserve valid bytes, text, tool status and original history. Revalidate on new reads/resume,
  correct stale MIME, keep diagnostics aligned and preserve nested upstream error codes.
  Cancel preparation promptly while preserving text-only scheduling and direct SDK compatibility.
  Reuse ingress validation verdicts and include decoder queue waits in the existing time budget.
  Avoid unused image snapshots for custom Runner callbacks and ACP transports.
  Decoder unavailability retains the existing image path with an explicit notice.
  Expose `validateImageBytes` through the LLM and media SDK; include the WASM codec in Bun
  binaries and release archives.
- Diagnose residual native request-content errors with the current Agent using a text-only
  request and the existing output/attempt budgets. Apply only evidence-backed request-view
  repairs, preserve completed and unknown-execution tool records, retain later valid reasoning,
  stop on new input/cancellation and allow one
  diagnostic plus one retry. Preserve precise image evidence through credential redaction;
  authentication, quota and transport failures keep their existing recovery behavior.
  Release settled image-validation contexts without retaining credentials or image snapshots.

---

## [0.7.96-rc.4] - 2026-09-13

Fourth release candidate of the v0.7.96 line: new Session startup no longer
scans unrelated Run event logs, and lost or corrupt event-sequence cursors
recover beyond stale cross-Runtime caches (Issue 334). Every rc.3 contract is
retained. npm publication remains a manual maintainer action.

### Fixed

- Initialize new Session event journals at sequence zero instead of scanning and
  parsing unrelated Run logs. This removes a synchronous startup stall that could
  also cause concurrent Session history reads to exceed their 15-second timeout.
- Bind cached event sequence floors to their journal epoch. When an existing
  sequence file is missing or corrupt, recover the durable log maximum even if
  another Runtime has left this process with an older cached floor, preventing
  duplicate event sequences and lost replay progress.
- Populate both Full RepoIntel routing and preturn caches during startup prewarm
  from the same worker result, avoiding a repeated routing query after the short
  inner cache expires while preserving the complete Full context.

---

## [0.7.96-rc.3] - 2026-09-13

Third release candidate of the v0.7.96 line: daemon capabilities are aligned
and accepted Shell Stops become recoverable while process-tree cleanup is
unknown, with shell results keeping their status and output. Every rc.2
contract is retained. npm publication remains a manual maintainer action.

### Fixed

- Project the owning Runtime's `sessionCancellation` and `toolInvocation`
  capabilities through the default daemon handshake and capability query.
  Explicit tool execution retains normal permissions, events and persistence.
- Keep an accepted Shell Stop unconfirmed while process-tree cleanup is unknown.
  Retry cleanup against the original Run, retain exact recovery references across
  owner restarts, and preserve known descendants when refreshing process identities.
- Preserve Run cleanup evidence during generic process sweeps, and propagate
  the owning Run's Shell cleanup registration through read/write child executors.
- Keep the cancelled/timeout status and captured output in shell results when
  process-tree cleanup cannot be confirmed: the unconfirmed-cleanup note is
  appended to the command outcome instead of replacing it. The background
  stop owns native termination, so cleanup never terminates the same
  process tree twice.

---

## [0.7.96-rc.2] - 2026-09-12

Second release candidate of the v0.7.96 line: a stale first Session Stop
request bound to an already terminal Run is rejected atomically before a new
Stop frontier is published. Every rc.1 contract is retained. npm publication
remains a manual maintainer action.

### Fixed

- Reject first `sessions.cancel` requests bound to a terminal Run before
  publishing a cancellation frontier, preventing delayed requests from stopping
  successor Runs. Accepted requests retain normal and post-restart replay.

---

## [0.7.96-rc.1] - 2026-09-12

First release candidate of the v0.7.96 line: trusted text authority is
unified across Runtime Sessions and direct SDK entries, and provider requests
carry live permission facts. Every beta.9 contract is retained. npm
publication remains a manual maintainer action.

### Fixed

- Unify trusted text authority across Runtime Sessions and direct SDK entries.
  Full Access now reaches native text transactions through `runKodaX`,
  `runManagedTask`, and each `KodaXClient.send`. Auto-approved concrete text
  calls can write their exact external target, including portable `tool_call`
  dispatch, without granting a directory or reusing approval across operations
  or Runs. Explicit denials and native integrity checks remain enforced.
- Include live host permission facts in direct and managed provider requests,
  including retries, independently of configuration defaults and prompt
  overrides. Runtime permission capability 6 fences older daemon authority.

---

## [0.7.96-beta.9] - 2026-09-12

Ninth beta pre-release of the v0.7.96 line, carrying FEATURE_299 (unified
Stop, Full Access and extension execution contracts) plus a legacy-metadata
paging fix. Every beta.8 contract is retained. npm publication remains a
manual maintainer action.

### Added

- FEATURE_299: unified Stop, Full Access and extension execution contracts.
  Owned Run controls and atomic Session Stop work independently of file locks
  across direct CLI, SDK, daemon, and ACP hosts with a single acceptance-versus-
  confirmation Stop contract. Full Access executes directly on the host without
  sandbox or approval prompts and without built-in dangerous-command fallbacks,
  while explicit forbidden rules stay enforced and prompt rules are rejected
  under Never approval semantics; `kodax execpolicy check --mode full-access`
  inspects that profile without running it. Managed extensions gain an
  execution contract with reload isolation, runtime/session separation, and
  lock-independent effects.

### Fixed

- Legacy large metadata no longer breaks Conversation continuation:
  `readConversationPageAdmission` pages oversized `actorSnapshot` metadata
  instead of misreading a >=64 KiB first line as `data_corrupt`, so
  snapshot-backed pages continue across the previous failure boundary.

---

## [0.7.96-beta.8] - 2026-09-11

Eighth beta pre-release of the v0.7.96 line: an explicit, audited opt-in for
legacy interrupt identities, retaining every beta.7 contract. npm
publication remains a manual maintainer action.

### Fixed

- Add `runtime.sessions.confirmIdentityAlias` for explicitly confirmed legacy
  interrupt identities. Registration verifies the original delivery receipt and
  session revision, preserves an immutable audit record, and rejects competing
  claims. Subsequent conversation, page and chunk reads apply the alias across
  saves, compaction and restart; older caches rebuild. Original messages and
  journal events remain intact. Unconfirmed historical identities are not inferred
  from text, timestamps or turn IDs.

---

## [0.7.96-beta.7] - 2026-09-11

The seventh beta pre-release of the v0.7.96 line: it carries every numbered-beta
contract (sandbox-first permissions, trusted text, Windows setup generation
11, context recovery, DeepSeek Anthropic-compat endpoint, compaction summary
policy, wire-faithful prompt-cache diagnostics) plus the multimodal and
interrupt-identity fixes below. npm publication remains a manual maintainer
action.

### Fixed

- Preserve text/image tool results through direct and managed dispatch, constructed
  Worker RPC, allowing guardrails, capacity recovery and MCP tool/resource adapters.
  MCP images persist as attachments; image-capable OpenAI providers receive tool
  images after valid paired responses, with matching prompt-cache diagnostics.
- Carry local execution failures and Worker error codes through child results,
  Actor metadata and Runtime/daemon status. Returned managed/MCP errors retain
  their error classification instead of appearing successful or as provider faults.
- Keep delivered interrupt entry references valid across context rewrites,
  storage reads/saves, compaction, restart and conversation pagination. Preserve
  explicit provenance, resolve physical ancestor aliases, reject competing claims,
  and rebuild older conversation caches. Equal text or timestamps never create aliases.

---

## [0.7.96-beta.6] - 2026-09-11

Sixth beta pre-release of the v0.7.96 line: a review-hardening pass that
makes prompt-cache diagnostics describe the actual provider wire, retaining
every beta.5 contract. npm publication remains a manual maintainer action.

### Fixed

- Prompt-cache diagnostics now mirror the provider wire: the Anthropic
  diagnostic repair mirrors the provider's pairing semantics — a retained
  orphan `tool_use` is answered with the interrupted-tool marker inside its
  pairing scope, real non-adjacent answers are hoisted, foreign and
  duplicate results are dropped, and other user blocks carry after the
  answers. The OpenAI diagnostic repair gains the same full pairing scope,
  and assistant projection keeps source order to match the
  order-preserving serialization, so the diagnostic hash describes the
  messages actually sent.
- A new prompt-cache wire contract suite (224 cases) proves the projected
  diagnostic envelope equals the real provider request across every
  built-in and custom Anthropic/OpenAI provider, including retained
  orphan calls that must stay distinct from a thinking-only placeholder.
- The native SDDL auto-inherited flag normalization parses the flag field
  instead of a blind string replace, preserving P/AR flags and S: sections,
  with its own regression test (89 native tests). `@kodax-ai/llm` exports
  `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` as the shared wire-contract
  constant.

---

## [0.7.96-beta.5] - 2026-09-10

Fifth beta pre-release of the v0.7.96 line. Two change streams: the built-in
`deepseek` provider moves to DeepSeek's official Anthropic-compatible
endpoint with a new default model and replayed-history repair, and Windows
sandbox setup advances to generation 11 with Codex-compatible profile/SSH
ACL exclusions (Issue 333). All earlier beta.4 contracts are retained. npm
publication remains a manual maintainer action.

### Added

- `deepseek-flash` (DeepSeek-V4.1-Flash, 2026-09-10): the new default on the
  built-in `deepseek` alias, speaking the official
  `api.deepseek.com/anthropic` wire with the `deepseek-v4-anthropic`
  reasoning preset (thinking adaptive, `output_config.effort`, signed
  thinking-block replay, count_tokens verification), 1M context, 384000 max
  output tokens, and native image input. The legacy text-only
  `deepseek-v4-pro` id stays selectable via `/model`. Cost rates use
  converted official CNY idle rates with recorded peak-hour equivalents.

### Fixed

- Replayed restored-session histories no longer 400 on strict endpoints:
  `repairToolCallHistory` answers an orphaned `tool_use` call with an
  explicit interrupted-tool marker instead of dropping it, Anthropic
  serialization keeps assistant blocks in their stored order while preserving
  the required `tool_result`-first user grouping, and error classification
  recognizes both wire dialects' pairing errors. Typed `AbortError`
  cancellation now takes precedence over provider message matching; the
  runner preserves the observed provider failure over a plain abort reason;
  SDK Runtime aborts use typed `DOMException` aborts; and the REPL
  distinguishes user cancellation from session-recovery cleanup.
- Issue 333: Windows sandbox setup generation 11 matches Codex's profile and
  SSH dependency ACL exclusions on read and write roots, keeping ordinary
  home/tool reads and the existing fixed ACL plus per-command
  token/concurrency mechanism. Generation-10 SSH ACE cleanup is setup-only,
  removes provably owned entries, preserves owner and unrelated ACEs, and
  retains the old SID/nonce/roots across interrupted retries. Generation-8/9
  protocol-only in-place upgrades keep their behavior. See
  `docs/test-guides/ISSUE_333_v0.7.96_REGRESSION_GUIDE.md`.

---

## [0.7.96-beta.4] - 2026-09-08

Fourth beta pre-release of the v0.7.96 line, retaining the beta.3 Windows WFP
probe repair, credential-bridge retirement, and all earlier sandbox-first,
trusted-text, permission-profile, context-recovery, and Provider fixes. npm
publication remains a manual maintainer action.

### Fixed

- Share manual and automatic compaction summary policy: `compaction.reasoning`
  applies to both summary paths independent of the main turn's effort. The
  default disables thinking where supported; always-thinking models use the
  existing side-query low-effort resolver. In-process callers set
  `KodaXOptions.compaction.reasoning`; Runtime hosts persist the same policy
  for `runs.start()` and `sessions.compact()` through `compactionReasoning`
  (`false` requests disabled thinking, `null` removes the Session override).
  Message/tool/system prefixes and routing affinity stay stable.
- Record bounded summary request metrics: successful compaction reports and
  `context.compaction.finished` optionally carry `summaryRequests` (one record
  per physical summary call, including map/reduce) and `commitMs` (durable
  save/callback duration). Each request records provider, model, requested
  reasoning, prepare/credential/provider timings, an optional first-delta
  offset, adapter-reported retries and wait, usage, and stop reason, and never
  includes prompt or output text.
- Manual compaction uses the effective Session provider/model unless
  explicitly overridden, never carries the previous provider's model into a
  switched request, restores the same budgeted ledger/file attachments, and
  records lineage `reason: 'manual'`. REPL `/compact` publishes success and
  clears the UI only after a durable save; a failed save restores the previous
  live context. Eligible-prefix coverage, protected atomic groups, the query
  ledger, and the summary prompt text remain unchanged.

---

## [0.7.96-beta.3] - 2026-09-08

Third beta pre-release of the v0.7.96 line, retaining beta.2 context recovery
and Provider fixes. npm publication remains a manual maintainer action.

### Fixed

- Repair Windows WFP probe allocation in KodaX doctor and ASRT 0.0.65: bind
  bounded distinct candidates below the proxy permit range and keep successful
  listeners alive through verification. SDK bundles, standalone binaries, and
  npm tarballs ship the audited dependency patch, including installs with
  `--ignore-scripts`. Build/pack rejects unexpected dependency source bytes.
  Build/pack CLI entry detection resolves real paths so linked workspaces and
  macOS temporary-directory aliases execute the patch and validation checks.
  Windows allocation, installed-package, and packaged Electron gates cover
  delivery and behavior; native protocol/setup and permission contracts stay unchanged.

- Separate production and source-test TypeScript checks while retaining SDK
  packaging and public entry points. Correct stale test contracts, await the
  memory-review Session ID, complete A2A task-state projection, and return the
  existing daemon-only error from embedded scoped credential methods.
- Retire the old RPC connection and socket when the same authenticated client
  identity takes over the credential/Host Tool reverse bridge. Clients now
  observe a reconnectable disconnect instead of remaining RPC-connected with
  an unusable credential channel. Reconnection can resume live scoped leases;
  stale closes/replies cannot detach the successor or replay dispatched tools.

## [0.7.96-beta.2] - 2026-09-07

Second beta pre-release of the v0.7.96 line: it retains the beta.1 sandbox-
first, trusted-text, and permission-profile feature set plus the Linux glibc
2.28 native build fix, and adds long-session context-boundary recovery and
Provider correctness fixes below. npm publication remains a separate manual
maintainer action.

### Fixed

- Recover long coding sessions at context boundaries: parse vLLM prompt counts
  without confusing output tokens or bounds, reclaim response reserve before
  terminal checks, and persist recoverable tool-output previews when protected
  recent history cannot fit. SA and AMA retry a rejected generation once after
  actual history reduction without replaying tools. Capacity diagnostics include
  safety margin and distinguish upstream bounds from exact token counts.
- Keep bundled Provider credential scopes shared across SDK, Agent summaries,
  CLI, and Runtime Worker requests, restoring keychain-only manual and managed
  compaction. Add bundle identity checks and real daemon broker regressions
  to CI and release gates (Issue 332).
- Omit empty `tools` arrays from OpenAI- and Anthropic-compatible streaming and
  non-streaming wire requests, so tool-free side queries such as Auto[LLM]
  classification remain compatible with strict vLLM gateways (Issue 329).
- Preserve a bounded, credential-safe structured Provider failure from Child
  Agent execution through Actor settlement and SDK Runtime diagnostics instead
  of replacing failures after tool execution with `failed without output`; the
  existing no-replay child fallback boundary is unchanged (Issue 330).
- Make custom Provider credential verification honor exact and lazy run-scoped
  credential authority, include credential acquisition in the timeout, fail
  closed for denied scopes, and redact opaque scoped credentials from returned
  diagnostics (Issue 331).
- Keep the cap-006 post-tool-result failure contract off the full-workspace
  repo-intelligence indexing path (`repoIntelligenceMode: 'off'`, matching the
  cap-057/cap-091/cap-095 precedent). The contract test previously indexed the
  whole workspace before `onSessionStart` and exceeded its 30-second budget
  under CI parallelism; the failure-shape contract is unchanged.

## [0.7.96-beta.1] - 2026-09-03

The first beta pre-release of the v0.7.96 line: it retains the full alpha.7
sandbox-first, trusted-text, and permission-profile feature set and adds the
Linux native compatibility fix below. npm publication remains a separate
manual maintainer action.

### Fixed

- Restored Linux glibc 2.28 compatibility for the FEATURE_295 native text
  authority (Issue 328). Linux x64/arm64 addons now compile with Rust 1.98.0
  inside architecture-matched, digest-pinned `manylinux_2_28` builders, and the
  normal staging path hashes and packages those prebuilt bytes without
  recompiling on the Ubuntu host. CI and release lanes scan every staged Linux
  addon and fail if any required symbol exceeds `GLIBC_2.28`, so private
  Kylin V10 / glibc 2.28 deployments can load the trusted text authority
  again. No text-transaction, CAS, lock, atomic-replace, receipt, or fail-closed
  runtime path changed.

## [0.7.96-alpha.7] - 2026-09-03

### Fixed

- Clarified the sandbox diagnostic boundary across the CLI, setup guide,
  `kodax_manual`, and public documentation: run `kodax sandbox doctor` directly
  in a host terminal or use `/sandbox` inside the REPL, rather than invoking the
  host control-plane doctor through the sandbox-first Bash tool. This prevents a
  healthy Windows sandbox from being misreported when its restricted account is
  correctly denied access to host-owned ASRT state; shell routing and sandbox
  permissions are unchanged.
- Added cold-start self-healing for stale Windows sandbox setup generations.
  A bare interactive CLI startup, including `kodax -r`, now checks the
  installed generation before creating the REPL Runtime and reuses the existing
  setup-only UAC boundary when migration is required. Concurrent startups
  converge on one setup operation; followers recheck the completed generation
  instead of installing again. Current state stays silent, and print-mode,
  daemon, SDK, and ordinary tool execution never elevate automatically or wait
  on the setup lock. A current marker now takes the same coarse fast path as
  Codex; when recovery is actually required, the unchanged setup operation runs
  in a child process while `kodax -r` and new-session startup display a live
  elapsed-time indicator instead of freezing the last picker frame.
- Require the setup/onboarding boundary to complete one no-side-effect native
  target-start/exit probe before reporting Windows sandbox recovery as ready.
  The released setup-generation-9 marker migrates in place to generation 10,
  retaining a healthy account SID and filesystem capability nonce. This closes
  the state where verify-only metadata looked ready while real Bash still fell
  back to host execution, without adding a command-path lock, queue, or retry.

## [0.7.96-alpha.6] - 2026-09-02

### Fixed

- Aligned the universal npm release audit with Windows native shell protocol
  10. The release workflow now validates the same manifest contract emitted by
  `build:native`, so a valid protocol-10 Windows artifact is not rejected as an
  incompatible protocol-9 package during GitHub pre-release assembly.
- Current native protocol 10 keeps isolated Skill Script execution POSIX-only
  on Windows because per-command denyRead remains unsupported.
- Moved broad Windows profile-root ACL convergence fully into versioned setup.
  Protocol/setup generation 10 marks those roots as setup-owned; ordinary
  admission only verifies their stable capability ACEs and returns a typed
  setup-required error when one is missing. Command-specific small roots retain
  additive convergence. This removes recursive `AppData` DACL propagation from
  target start without adding a lock, queue, per-root timeout, or command retry.
- Expanded the existing ASRT Windows proxy range to 64 ports and removed KodaX's
  process-local broker-capacity/idle-eviction gate. Up to 32 exact network
  authorities now rely on OS bind arbitration across Runtime processes; broker
  pooling, reference ownership, and bounded idle cleanup remain unchanged.
- Made explicit CLI and public SDK sandbox doctor execute one no-side-effect
  identity probe with host fallback disabled. `ready: true` now proves a real
  target start and successful exit, while internal startup/admission readiness
  remains verify-only. The explicit probe can republish a missing exact-hash
  native cache object from its pinned packaged bytes, but never runs setup or
  repairs ACL policy. Native request diagnostics retain protocol, setup/broker
  generation, artifact hashes, failure phase, and final sandbox failure evidence.
- Kept unlowerable nested shell commands opaque, matching Codex's host-policy
  boundary. Recognized `cmd` and PowerShell forms are still recursively checked,
  explicit outer/interpreter rules still apply, and concrete critical effects
  remain fail-closed. Command complexity never changes sandbox selection: these
  calls remain sandbox-first, and parser uncertainty is considered by Edits or
  Auto[LLM] only after a genuine sandbox pre-start failure reaches the host
  boundary instead of becoming a synthetic non-overridable forbid.
- Pinned every loaded embedded Windows native manifest to its exact immutable
  protected-cache generation. A long-lived npm-linked CLI or SDK process now
  reuses the already verified executable for its embedded hash before consulting
  a mutable rebuilt `dist/native` source, so overlapping builds cannot mix a
  TypeScript host with another native evidence generation. A genuinely new hash
  is still published atomically, without a command lock, queue, or retry loop.
- Stopped per-command Windows cleanup from deleting the shared private-Temp
  parent. The native command's lifecycle/Job-drain result is now authoritative
  before its unique Temp leaf is removed; a bounded leaf cleanup failure emits
  a diagnostic instead of turning an already proven exit into a Tool Error.
  This fixes the intermittent `rmdir ...\\kodax-sandbox\\<root>: EPERM` seen
  under concurrent packaged Electron smoke without adding a lock, queue, or
  command replay.
- Removed the two remaining Codex-alignment gaps that could make Bash unusable.
  Windows roots use stable read/write/deny capability ACEs, while each command
  token activates only its authorized capabilities. Setup owns broad profile
  grants; admission accepts already-effective setup grants read-only and never
  downgrades or clears a capability installed for another command. Windows
  shell `%TEMP%`/`%TMP%`/`%TMPDIR%` now point to one empty private directory per
  command under the system temporary directory, so ordinary admission never
  recursively rewrites the shared system Temp/AppData tree. No lock, queue, or
  command retry was added.
- Restored SDK/daemon host-boundary fallback by forwarding
  `authorizeShellHostExecution` through the Coding tool-execution context. A
  cleanup-proven pre-start sandbox failure can therefore reach the existing
  Auto[LLM]/Exec Policy decision instead of stopping at the misleading
  "requires a new permission decision" message.
- Advanced the Windows SDK/daemon sandbox contract to `sandboxRuntime:11`.
  An idle same-version daemon from an earlier npm-link build is now replaced
  through the existing authenticated upgrade path instead of silently reusing
  its older admission behavior; busy daemons remain fail-closed and untouched.
- Retire a shared Windows network-broker generation when a started native host
  proves runner/controller-path loss. Existing holders remain untouched, while
  the next command creates a fresh generation instead of reusing a controller
  that is already exiting and waiting for target-start attestation to time out.
- Preserved terminal input across bare `kodax -r` session selection in the
  compiled Bun/Windows release. A successful picker hands raw-mode ownership to
  the next owned renderer; cancellation, preparation failure, classic REPL, and
  final terminal cleanup retain their existing behavior.
- Closed two portable Bash lifecycle gaps without adding a command lock or
  retry loop. Broker-control close/error/overflow now still runs the prepared
  request cleanup before reporting failure, and background execution is not
  reported as started until the wrapper has an OS PID; asynchronous spawn
  rejection therefore cannot return `PID: undefined` or leak prepared state.
  Process settlement and output capture are attached immediately after spawn,
  so a fast target that exits during start attestation cannot lose its output,
  completion footer, or request cleanup.

## [0.7.96-alpha.5] - 2026-09-01

### Fixed

- Completed the Windows sandbox concurrency correction without adding a
  machine-global command lock or queue. Every command owns its runner pipes,
  exact process handle, creation-time kill-on-close Job, cancellation state,
  and terminal evidence; cancellation is observed before synchronous launch
  preparation and all abort paths finish Job drainage before host exit.
- Removed the remaining startup/termination race: a command that has not
  published a nonce-bound Resume record may use the one-second pre-start
  cleanup path, while a Resume discovered during that window extends the wait
  to the normal terminal-attestation budget instead of being killed early.
- Restored fail-closed admission ordering in the Windows native host: policy
  boundary validation (protected control-state overlap, restricted-account,
  and terminal-record checks) runs before the host consumes controller
  bootstrap input, so a forged or policy-opaque request is rejected with its
  structured error instead of stalling until the operation deadline. Valid
  commands still observe termination control before setup and launch.
- Treated the Runtime daemon `0.0.0` development sentinel as having no
  provable SemVer ordering. Such an owner attaches in place instead of being
  classified as an older daemon for the version boundary, so SDK test and
  development harnesses reconnect without a forced replacement, while every
  documented versioned-capability boundary, the never-downgrade guard, and
  the non-SemVer fail-closed path are unchanged.
- Restored the portable shell adapter's protected-read gate that the
  sandbox-first routing restructure dropped: on POSIX, a model Bash read
  carve-back that targets the trusted text native state roots fails
  preparation with the structured protected-state error before any broker
  spawn, matching the SDK executor and Windows control-state gates.
- Made content-addressed Windows native artifacts self-healing on execution.
  A missing new-version artifact is published atomically, concurrent publishers
  converge without a global mutex, and ordinary commands verify stable file
  identity, physical cache containment, and content hash without launching a
  PowerShell verifier. Owner/DACL construction remains part of atomic
  publication; `sandbox doctor` remains verify-only.
- Made Runtime daemon upgrades version-safe. An alpha.5 execution client
  replaces an idle older daemon on first connection, leaves a busy older daemon
  running with a recoverable error, never downgrades a newer daemon, and never
  mutates an owner whose version is not comparable SemVer.
- Completed sandbox self-healing at the process facts that own it. Failed
  target-start/controller generations roll out of reuse without stopping live
  holders; an unconfirmed process remains in fixed-port capacity accounting
  until `close`, while spawn failure without an OS process cannot leak capacity.
  Native-host bootstrap delivery failure does not blame or retire a healthy
  shared broker. No command lock, queue, or new permission restriction was
  introduced.
- Made simultaneous and staggered npm-linked/`kodax -r` upgrade clients
  converge on one idle incompatible-daemon replacement, including a peer that
  attaches between preflight and settlement or after the durable prepared
  ticket but before its revision CAS. One authenticated follower resumes that
  exact durable ticket after detaching while the first client and any other
  followers only observe the owner change; active or untrusted work remains untouched.
## [0.7.96-alpha.4] - 2026-08-30

### Changed

- Replaced the legacy Plan/Edits/Auto[RULES]/Auto[LLM] permission shape with
  four canonical profiles: Plan, Edits, Auto[LLM], and Full Access. Legacy
  `auto-in-project` and Rules selections migrate to Auto[LLM]; `/auto-engine`
  and auto-rules loading are removed.
- Made shell containment sandbox-first. Successful sandbox execution is silent;
  only a proven pre-start denial or unavailable backend reaches Exec Policy and
  the Edits user boundary or Auto reviewer. Started or uncertain commands are
  never replayed, and an approved boundary has at most one host attempt.
- Added JSONC Exec Policy (`~/.kodax/exec-policy.jsonc`, plus explicitly trusted
  repository policy) with deterministic `allow`/`prompt`/`forbidden` prefix
  rules, strictest-match evaluation, administrator forbids, narrow critical
  fallbacks, and the non-executing `kodax execpolicy check` command.
- Auto review now runs only at an exact host boundary, uses fixed 90-second and
  one 180-second retry deadlines, fails closed on reviewer infrastructure
  errors, stops a turn after the bounded denial thresholds, and never opens an
  automatic approval prompt. A later informed natural-language instruction is
  reviewed again.
- Aligned the workspace sandbox with normal development use: inherit the host
  environment except fixed KodaX/Electron execution controls, allow external
  network and system temporary writes, permit broad reads including Agent Home,
  credentials, and global Git configuration, and stop disabling global Git.
  The obsolete `sandbox.envPass` input is inert.
- Advanced the public Runtime contract to `runtimeAutoModeGuardrail:5` and
  `sharedSessionSettings:2`, with exact canonical/input permission types,
  host-owned Exec Policy/Auto-review options, ACP mode exports, and safe daemon
  replacement so an alpha.4 client cannot silently attach to alpha.3 routing.
  An idle older daemon is replaced automatically; a busy older daemon is left
  intact and reported as a recoverable upgrade boundary, while a newer daemon
  is never downgraded by an older client. A non-SemVer/unknown daemon version is
  likewise left untouched because its ordering cannot be proven.
- Synchronized README, PRD/HLD/DD/ADR, feature and release records, public
  configuration/SDK guides, config templates, package contents, test guide,
  and `kodax_manual` with the same sandbox-first contract.

### Fixed

- Removed the shell-tool fallback that could execute unsandboxed after native
  sandbox bootstrap and termination both failed. The boundary is now explicit,
  policy-reviewed, and single-attempt.
- Closed administrator Exec Policy bypasses through recognized nested Windows shells.
  `cmd /C` and `/K`, PowerShell command selectors/abbreviations, and strict
  UTF-16LE `EncodedCommand` payloads are recursively evaluated. Unlowerable
  bodies remain opaque full-argv operations for exact outer policy and the
  normal Edits/Auto[LLM] boundary; only explicit matched forbids and concrete
  critical effects are non-bypassable.
- Corrected the Windows shell concurrency regression at its setup/admission
  boundary. Protocol 9/setup generation 9 removes every machine-global ACL
  mutex from ordinary admission. Each canonical root receives one
  policy-independent stable ACE set for `AllowRead`, `AllowWrite`, and
  `DenyWrite`; the command token activates only its exact capabilities. Missing
  ACEs converge additively with `SET_ACCESS` plus DACL readback, without
  revocation, a cross-process target mutex, or a serialized command lifetime.
  This removes both the observed 240-second global-mutex stall and the
  deterministic 75-second failure caused by applying a separate five-second
  mutex wait to each of 15 roots. Generation 8 remains the proof boundary for
  the one-time legacy ACL removal; generation 9 upgrades a healthy account in
  place, preserving its SID/group and filesystem nonce without replaying that
  cleanup. Setup first publishes a protected non-ready `installing` marker; the
  elevated parent validates that exact digest-bound marker and synchronously
  converges NUL compatibility plus profile read capabilities. The caller
  publishes the ready marker only after the parent succeeds. No helper or
  migration overlaps ordinary admission, system TMP is not prewarmed, and
  native protocol/setup advance to `9`, while the published Runtime capability
  is `sandboxRuntime:10`;
  so a newly linked CLI replaces an idle daemon that still carries the setup-8
  ACL behavior and refuses a busy one instead of mixing generations.
- Fixed first-launch policy construction when a custom `KODAX_HOME` is below the
  system temporary write root. KodaX now creates only its fixed protected
  `sandbox-runtime`, `native-text-state-v1`, `runtime`, `processes`, and `learned`
  directories before passing them as Windows deny-write roots, so native
  validation never rejects a missing host-owned root. This adds no lock, queue,
  ACL mutation, or command-lifetime coordination.
- Preserved failed managed-turn history across `kodax -r`. The run-end failure
  path now commits the already-rendered Assistant summary, Sidecar Verifier
  verdict, and terminal error in their original order. The JSON load guard also
  accepts the typed `sidecar` item, including a save/load/save/load round trip;
  a first failed turn containing only this presentation history remains
  resumable and visible in the session index. If its first durable write fails,
  the retry reuses the already-staged snapshot instead of appending the
  Assistant/Sidecar/error batch a second time.
  Sessions already overwritten by an older build cannot reconstruct text that
  was never committed to their session file.
- Moved control-directory provisioning and legacy ACL recovery out of the
  command hot path. Setup owns those machine changes. Native executable images
  use a content-addressed self-healing boundary instead: ordinary admission
  verifies stable file identity, physical cache containment, and the protected
  hash locally, without a PowerShell subprocess. A newly installed or
  `npm link`ed hash is atomically published once if and only if its destination
  is missing; publication constructs and verifies owner/DACL state. Concurrent
  publishers share the immutable winner without a global mutex, and corrupted
  content remains fail-closed rather than being silently repaired. Protocol 9
  requires a hash-bound protected
  setup marker, and the native host holds its non-delete-sharing handle until
  the target's `Started` record is durable. Setup therefore cannot rotate a
  generation across an admitted target-start window. Protocol-8 and older marker
  retirement is setup-only and does not impose the former 301-second admission
  drain; a healthy fixed account is reused so existing sessions keep their
  identity while the new protected marker is published.
- Closed the remaining native-host termination gaps. The host consumes its
  bootstrap and begins cancellation observation before synchronous ACL/desktop
  preparation, binds the runner process handle before protocol decoding, and
  waits for the winning abort path to durably publish Job-drain evidence before
  exiting. Before the nonce-bound Resume record exists, confirmed host-tree
  termination proves that no target ran and avoids an extra 12-second terminal
  attestation wait.
- Removed the cross-process command-lifetime filesystem-effect coordinator from
  Bash, trusted text tools, and worktree lifecycle. Same-file text mutations
  retain their narrow kernel/CAS ordering; same-path worktree calls retain a
  process-local queue, while different worktrees and Runtime processes use
  Git's own locks. Deprecated lease exports remain inert for source/ABI
  migration and old coordinator files are ignored, so stale alpha state cannot
  block a new KodaX process.
- Made each native shell independently own its request, pipes, restricted
  token, Job, resume/started records, and terminal proof. Windows per-command
  `denyRead` now fails closed as structured `unsupported_policy` before doctor,
  setup, DACL mutation, or target start: `WRITE_RESTRICTED` does not enforce a
  restricting capability SID for reads, so claiming containment was incorrect.
  Consequently, isolated Skill Script execution on current native protocol 9
  is POSIX-only; `createAsrtSkillScriptRunner` rejects Windows as unavailable
  instead of weakening its required per-command `denyRead` policy.
  The field remains wire/API compatible, and setup alone can retire legacy
  execution receipts and ACEs.
  Terminal/termination proof failures now propagate through cleanup instead of
  being reported as a successful command. Crash-left atomic-publication staging
  files are removed only after an exact dead-PID and age proof. Network brokers
  are reused by exact authority, retire failed readiness attempts, and use the
  bounded five-broker pool without a one-second idle teardown race. A broker
  remains referenced while starting or leased and detaches from the Node event
  loop only when idle, preventing independent Runtime processes from exiting
  with an unsettled top-level command.
- Closed the controller-loss reuse race without waiting for unrelated commands.
  Any broker generation implicated by target-start or terminal-proof failure is
  removed from the reusable map immediately; existing leases finish on that old
  generation, while the next same-authority command creates a fresh generation.
  Detached generations remain in live-capacity accounting until their process
  exits, so rolling replacement cannot overrun ASRT's fixed proxy ports. No
  holder is stopped and no lock or queue is added. A caller-local timeout or
  abort still leaves a healthy shared startup intact.
- Capped each Windows native startup/control phase at 15 seconds without
  replacing the caller's command deadline, matching Codex's phase-local runner
  startup bound. If termination then proves that the nonce-bound Resume record never
  existed, Bash reports pre-start unavailability through the existing permission
  boundary; started or uncertain commands remain non-replayable.
- Made simultaneous npm-linked clients self-heal one idle incompatible daemon.
  Token-authenticated temporary upgrade identities elect one inventory leader;
  followers detach and reconnect after the existing fenced replacement. This
  adds no ordinary command lock, queue, permission restriction, or daemon kill
  of active work.
- Closed prepared-invocation leaks in foreground Bash and the public sandbox
  SDK. Generation validation now runs immediately before native host spawn;
  synchronous spawn failure and other proven pre-start exits remove the native
  request and release the broker lease exactly once. Git Job-binding failure
  keeps durable child tracking until process-tree drain is proved by background
  recovery instead of unregistering an unknown tree.
- Preserved an already wrapped Windows `cmd /S /C` command tail across the
  native runner boundary. The runner no longer adds a third quote layer that
  made a successfully attested background shell immediately exit with “path
  not found” before running its requested program, including when a quoted
  executable is followed by an unquoted final argument.
- Legacy execution-scoped denyRead receipts are read only by explicit setup for
  one-time migration. Ordinary admission never scans or repairs them.
- Native requests also stop adding the protected artifact cache as a redundant
  `denyWrite` root; setup generation 8 removes only provable obsolete
  sandbox-account guards and preserves ambiguous administrator ACLs. Real
  Windows coverage holds one command active for up to 120 seconds while a
  second Runtime must start and complete in under 15 seconds, and exercises
  stale control staging, broker pressure, timeout/Job drain, and parallel
  workspace writes.

### Removed

- Removed the public `/repl` export `allowsAcceptEditsClassifierFallback` with
  no replacement. The Runtime now owns the only shell-boundary route;
  embedders must not install a second Accept Edits classifier fallback.
- Removed the stale public `createAgentHomeShellBoundaryGuardrail` helper and
  its options type. It imposed a second Agent Home/opaque-shell block outside
  the Runtime-owned sandbox-first route and has no replacement.

## [0.7.96-alpha.3] - 2026-08-29

### Added

- Added the v2 scoped Provider credential broker for keychain-only manual
  compaction, lazy multi-Provider routing, internal Agent turns, detached
  Workflows, and secret-safe effective-config provenance. Added bounded daemon
  client inventory for shared-daemon diagnostics.

### Changed

- `0.7.96-alpha.3` ships this change. Shared-daemon native, constructed, and
  workflow Agent turns now require an explicit scoped
  credential binding; External Agents remain on their independent
  `credentialRef` plane. Restart an older daemon before using v2 bindings.
- Agent authority wire records are closed and reject unknown fields. Existing
  host extension data must remain under `metadata`.

### Fixed

- Internal side queries (auto-mode classifier, fallback verification) now
  resolve the lowest enabled reasoning effort for models that cannot disable
  thinking, instead of requesting a disabled `none` effort through its alias;
  a profile with no fully usable enabled effort keeps the side query enabled
  through an explicit `auto` effort.

## [0.7.96-alpha.2] - 2026-08-28

### Fixed

- Restored the Windows boot-identity PowerShell resolution helper that the
  FEATURE_295 cleanup deleted while its last caller stayed (Issue 325). On
  v0.7.96-alpha.1 every Windows exit settlement crashed with
  `windowsAclPowerShellExecutable is not defined` and left sandbox cleanup
  `unverified`. v0.7.96-alpha.1 is broken on Windows; upgrade to
  v0.7.96-alpha.2.

## [0.7.96-alpha.1] - 2026-08-28

### Fixed

- FEATURE_296 replaces the local tool-result capacity hard gate with
  capacity-debt admission plus a bounded recovery ladder (ADR-067). Executed
  `tool_use`/`tool_result` pairs always commit; an over-budget batch records
  `capacityDebt` metadata with its artifact pointer instead of aborting the
  Run. The next iteration's compaction relieves the debt (a still-over
  compacted transcript commits best-effort with `stillOverCapacity`), the
  output reserve shrinks floor-bounded (3000) while over capacity — both in
  the post-compaction judgment and on the wire-level request — and an
  irreducibly oversized fresh user input degrades to a preview head plus a
  run-scoped volatile pointer the model pages in slices, on the request copy
  only; the full input stays behind an unguessable in-memory capability that
  is removed when the Run ends and leaves no filesystem residue. A
  transient compaction-summarizer failure fails open until the existing
  circuit breaker opens; repeated failures or reducible still-over-capacity
  results then produce a typed capacity terminal instead of repeatedly
  invoking the summarizer. An irreducibly oversized fresh input does not spend
  that summary-failure budget, and paging its transient capability cannot be
  re-spilled into the global tool-result store. Provider output-token and
  reasoning self-heal state is likewise request-local, so concurrent Runs
  sharing a cached provider cannot alter one another. Runner final recounts
  stamp capacity debt even when only the final
  assembled batch crosses the budget. Local capacity terminals now classify as
  `failureKind: "context_capacity"` with structured `contextTokens`
  (`required`/`available`) — never masked as a provider credential failure,
  classified by isolated class identity rather than message text — and the
  daemon schema plus resume round-trip preserve the new fields.

- Classified Runtime failures now expose one credential-safe `failureDetail`
  across failure events (or settlement `run.updated`), Run result/status, and
  Session diagnostics. The stable
  KodaX `providerErrorCode` is kept separate from bounded upstream codes and
  request metadata; KodaX-owned `safeMessage` templates never copy provider
  response text, credentials, prompts, headers/bodies, URLs, local paths,
  stacks, or raw errors.

- Unified text diffs now use budget-capped anchored LCS matching, grouping
  replacement blocks as removals followed by additions without duplicating
  shared context. REPL diff context stays legible, and add/remove backgrounds
  span the full terminal row while preserving selection highlighting.

- FEATURE_295 separates cross-platform trusted text transactions from shell
  containment. On Windows, Linux, and macOS, `write`, `edit`, `multi_edit`, `insert_after_anchor`, and
  `undo` no longer enter ASRT/workspace-session/helper state; final identity,
  per-slot kernel locking, revision CAS, flushed atomic replacement, and
  stale-safe undo are enforced in the trusted Runtime; Unix uses a fixed
  per-UID coordination root shared across Runtime config homes, a separate
  protected addon cache, descriptor-bound loading, no-follow walking,
  kernel `flock`, file/parent `fsync`, atomic rename, and ownership/mode/xattr/
  Linux inode-flag and macOS extended-ACL/file-flag preservation.
  Atomic replacement is now an explicit commit point: Windows performs no
  fallible cleanup afterward, while Unix post-rename durability/rollback
  uncertainty carries a complete receipt as `text_mutation_commit_uncertain`
  and forbids blind retry. Windows preserves effective DACL entries; the
  filesystem may canonicalize DACL inheritance/protection control during
  replacement. Linux ZFS remains fail-closed until its case and
  normalization semantics can be proven from a descriptor. Unix commits now
  derive their namespace slot before locking without reading the target; all
  target bytes and identity are observed under the slot lock, so a concurrent
  atomic replace becomes the intended stale result instead of a false hard-link
  rejection (Issue 320).
  The Windows native
  shell runner keeps framed stdin/process containment but drops the
  command-lifetime filesystem-effect owner, uses a nonce-bound per-policy private desktop,
  and suppresses final-target modal faults while preserving exit status, allowing independent policies,
  Sessions, and Runtime processes to execute concurrently. `CloseStdin` no
  longer closes the host control stream: cancellation and timeout send a
  distinct `Terminate` frame over authenticated directional control/event
  pipes, wait for the runner to prove the Job empty through a nonce-bound
  terminal record, and preserve the original stop reason; generic PID-tree
  cleanup is emergency-only. The incompatible native shell protocol advances
  to v5. Request and terminal state now lives under a verified no-reparse,
  protected host/SYSTEM-only control directory. SDK policy validation and the
  native host independently reject overlapping allow roots and deny roots at or
  below this boundary before ACL authorization or target creation. Doctor is
  verify-only; explicit setup creates missing state or repairs only an empty,
  no-reparse, host-owned direct child after proving the sandbox SID idle.
  Packaged Electron Node targets consume and scrub `ELECTRON_RUN_AS_NODE` before
  target or descendant code loads. The incompatible
  authority split advances Windows `sandboxRuntime` to v6 so clients cannot
  silently reuse a daemon that still implements the v5 graph. Existing
  installations perform a one-time idle-account SID rotation through
  `kodax sandbox setup`; native shell admission validates the resulting
  machine protocol/SID generation before broker launch. Both native artifacts
  are checked against an embedded manifest and loaded/executed only from a
  protected content-addressed store whose immutable-image verification remains
  shareable across concurrent Runtime processes. Packaged Electron hosts now
  resolve only explicitly unpacked physical native files before applying those
  checks; the release smoke asserts both KodaX native files and the Windows ASRT
  runner are present under `app.asar.unpacked` (Issue 319). Linux/macOS shells remain
  per-command ASRT bubblewrap/Seatbelt calls with no KodaX workspace-session
  owner (Issues 304–306). Public POSIX sandbox calls now require target-start
  attestation over a broker-only bounded control pipe. A proven pre-target exit
  returns structured `backend_launch_failed`; a missing, malformed, or
  mismatched control frame returns `execution_uncertain` and forbids blind
  retry instead of misreporting that the command did not run. The ASRT-owned
  runner's pre-main creation window is
  recorded separately as Issue 307; final targets remain creation-time Job
  contained. Runner loader/pre-main modal faults are part of that same upstream
  bootstrap residual; it does not reach trusted text tools.

- Bundled Windows binaries (Bun `--compile`) no longer resolve the Windows
  sandbox runtime binary onto Bun's virtual `B:\` drive: the build ships a
  `vendor/srt-win/<arch>/srt-win.exe` sidecar next to the executable,
  `resolveSrtWinSourcePath()` prefers it in bundled builds, and
  `kodax sandbox setup` installs through the prepared runner's resolved
  descriptor instead of the library's module-relative lookup (Issue 303).

- Windows ASRT import now accepts a package-store hardlink only in a bundled
  build, after a handle-bound bounded read matches the embedded release
  SHA-256. Development manifests and sources remain single-link. KodaX still
  copies it into the protected content-addressed cache, whose executable must
  remain single-link, ACL-protected, and hash-correct. Valid package layouts no
  longer make model-issued Bash silently use the declared normal-permission
  fallback (Issue 317). The repository now declares npm as its package manager;
  alternate local package metadata remains outside the project contract.

- Windows native shell admission no longer writes traversal ACEs to every
  allow-root ancestor. The restricted target's enabled traverse privilege
  reaches an exact capability-protected root without directory-list/content
  authority, while explicit deny-ancestor conflicts remain rejected. This
  avoids unbounded profile-DACL propagation and restores cold `%TEMP%` shell
  startup within the existing deadline (Issue 318).

### Added

- Custom providers can opt into image / vision input with a single
  `"imageInput": true` field (typical for self-hosted multimodal models on
  vLLM / SGLang OpenAI-compatible endpoints, e.g. Qwen-VL). The flag forces
  `capabilityProfile.multimodalSupport: "image-input"` on every surface —
  provider instance, keyless capability queries, media routing, and the
  provider-policy gate — so image artifacts pass `MODEL_INPUT_UNSUPPORTED`
  validation and are forwarded as standard `image_url` blocks. Leaving it
  unset changes nothing; text-only models keep the pre-send rejection.
- DeepSeek vision model `deepseek-v4-flash-vision-exp` is registered on the
  `deepseek` provider (selectable via `/model`). It reuses the existing
  OpenAI-style `image_url` wire path, so pasted/read images are forwarded on
  user turns, while `deepseek-v4-flash` / `deepseek-v4-pro` stay text-only via
  per-model media routing (ark-coding mixed-capability convention). Cost
  accounting uses flash pricing — images bill as size-derived tokens (≤384 per
  image) at text-token rates.
- `glm-5.3-flash` (published 2026-08-26) is registered on `zhipu`,
  `zhipu-coding`, and `zai-coding` (selectable via `/model`). It is the first
  natively multimodal GLM: image input is routed and validated end-to-end
  (Anthropic-compat image blocks on the coding routes, `image_url` on the
  public route), video stays provider-native-unwired, and file input remains
  unwired end-to-end. 1M context, 131K output, cannot disable thinking (same
  `zai-glm-5.3` effort mapping as `glm-5.3`), and priced from the official
  announcement at $0.15 input / $0.50 output / $0.03 cached input per million
  tokens. Defaults stay on `glm-5.3`; `glm-5.3` / `glm-5.2` remain text-only
  image-unsupported.
- Release publication now ships CI-built bytes. The npm package embeds
  prebuilt native authorities for five platforms, which only the Release
  workflow's cross-platform matrix can assemble, so the universal tarball is
  built by its `npm-package` job and attached to the GitHub Release as
  `kodax-ai-kodax-<version>.tgz` + `kodax-ai-kodax-npm.sha256`. `node
  scripts/release.mjs` (no arguments) downloads those exact assets, verifies
  the sha256 checksum and sidecar audit, and publishes them; on a local
  machine `--pack-only` produces a host-only LOCAL TEST TARBALL that keeps
  `private: true` (npm refuses to publish it) for `npm install <path>` SDK
  consumer testing. The asset download honors `HTTPS_PROXY` / `https_proxy`
  through undici's `ProxyAgent` (Node's global fetch ignores proxy env vars,
  so proxy-only machines previously failed with an opaque connect timeout);
  network-layer download errors now surface the underlying cause.

---

---

> Earlier releases (`v0.7.95` and prior) are archived in [docs/CHANGELOG_ARCHIVE.md](docs/CHANGELOG_ARCHIVE.md).
