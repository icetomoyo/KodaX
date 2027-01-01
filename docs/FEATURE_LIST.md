# Feature 总表

> 这是活跃 roadmap 与近期完成项索引：保留仍需计划/实现/验证的 feature，
> 并保留 archive cutoff 之后的近期发布项。更早的已发布、取消、吸收、搁置
> 历史见 [FEATURES_ARCHIVED.md](FEATURES_ARCHIVED.md)。
> 版本设计细节见 [docs/features/v{VERSION}.md](features/)；发布历史见 [CHANGELOG.md](../CHANGELOG.md)。

---

## 当前概况

| Item | Value |
|---|---|
| Current released version | `v0.7.97` (Git tag), the stable release of the v0.7.97 line |
| Current package version | Public npm `latest` is `@kodax-ai/kodax@0.7.97` (2026-12-10 verification); `alpha` is `0.8.0-alpha.6` and `beta` is [`0.8.0-beta.1`](https://www.npmjs.com/package/@kodax-ai/kodax/v/0.8.0-beta.1) (verified 2026-12-31). The local development / pre-release package version across all workspaces is [`0.8.0-beta.1`](release.md#v080-beta1-release-preparation). |
| Workspace baseline | `llm / agent / coding / host / repl` 5 core packages + private optional `artifacts` source workspace; one public npm package |
| Released implementation | [FEATURE_301 v0.7.97](features/v0.7.97.md#feature_301-managed-artifact-sdk-and-ppt-review-loop) — managed Artifact SDK and PPT review loop, released in `v0.7.97-alpha.4` and extended with the unified Artifact SDK in `v0.7.97-alpha.5`; [FEATURE_298 v0.7.97](features/v0.7.97.md#feature_298-product-host-and-client-contract-simplification) — unified product Host and client contract, T01–T56 implemented, released through `v0.7.97-alpha.3` and extended with startup streamlining, Session recency ordering, draft admission, concurrent-launch recovery and shared-Session Host ownership resolution through `v0.7.97-alpha.7`; [FEATURE_299 v0.7.96](features/v0.7.96.md#feature_299-unified-stop-full-access-and-extension-execution-contracts) remains stable through `v0.7.96` |
| Result review | Main-agent evidence checks + universal visual-review skill; verifier retirement released in alpha.4; missing visual capabilities remain unverified; [design](ADR.md#verification-responsibility-and-tradeoffs) |
| Artifact distribution revision | `2026-10-18` — one `@kodax-ai/kodax` npm package; four `/artifacts` subpaths and resources staged in the main tarball; local implementation, not yet published |
| Current Artifact SDK additions | Unified visual evidence SDK and format backends released in `v0.7.97-alpha.5`: nine public operations, PDF/image/SVG/DOCX evidence, local HTML/SMIL capture and same-Host PNG reads; [support and limits](ARTIFACT_SDK.md) |
| Current development | `0.8.0-alpha.6` pre-release on `main` (merged from `KodaX-next-dev`; `v0.8.0-alpha.1` was published on 2026-12-17 and `v0.8.0-alpha.2` on 2026-12-18 with Host protocol v2 `kodax/2` revision 9, `341`–`344` Completed, no Planned or InProgress features left for `v0.8.0`, v1 removed, 5 core packages with `@kodax-ai/host`, notes-only memory, TUI v2 & REPL unification, Session wake, native video input, live MCP progress & resources, first-class ACP persistence, npm 12 / OIDC publishing; `0.8.0-alpha.2` added built-in model capability presets on custom relays, truncated-answer recovery (`output_limit`) and the TUI keyboard parity, Markdown tables and mid-run Session switching, without a new feature ID; `0.8.0-alpha.3`, published on 2026-12-21, moved the Host protocol to revision 10 with `FEATURE_345`, provider-level model tiers, tier-aware `sideQuery`, hook `abortSignal`, and TUI input history/wrapping; `0.8.0-alpha.4`, published on 2026-12-23, moved the Host protocol to revision 11 via ADR-113, eliminated Host v2 event-loop stalls and full session/run rescans, and hardened the Windows effect Job PowerShell supervisor startup budget and release archive retry). `0.8.0-alpha.5` keeps Host protocol revision 11 with no new feature ID: it refreshes model catalogs and presets (Claude 5.6, GPT-6.3 Astra, Kimi K3.2 Flash, Qwen 4 & 43 presets, cross-provider GLM-5.4, MiniMax `DeepSeek-Flash`, MiMo `mimo-v2.6-pro-ultraspeed`, Ark Doubao Seed 2.1), cuts first-turn RepoIntel scans, `session.list` lock-queue stalls and large-session I/O, and hardens session read/sidecar cache isolation, legacy headerless settings reads, `git rm --cached` porcelain handling, and Windows async `watchSessions` error resilience. Includes all `v0.7.97` stable fixes backported from `KodaX-next-dev`; Issues 480, 481, and 482 are fixed (`FEATURE_331`/`332` and `842bc6942`). `0.8.0-alpha.6` keeps Host protocol revision 11 and adds Unix trusted-text metadata fixes, REPL live updates, finished-task folding, and a context meter based on the compaction threshold. Unreleased commits after `v0.8.0-alpha.6` advance `kodax/2` to revision 12 (`812970374`: run-scoped ephemeral multimodal images on `blob.begin({ ephemeral: true })` and `input.submit.prompt.ephemeral[].images`) and revision 13 (`480eaf3e6`: per-generation `budget.maxProviderAttempts`, structured `View.activity.providerRetry`, and strict ephemeral anchor-loss semantics). See [release preparation](release.md#v080-alpha6-release-preparation). |
| Visual harness implementation | P3/P4/P5/P6 implemented within declared scope and released in `v0.7.97-beta.5` through the next-dev integration (historical delivery & closure records archived in Git history). P7 task-value evaluation concluded **mixed; net task-quality/token value unproven**, against optimized pre-visual 1826cc22. The 2026-10-29 plan's "not executed" state and old r3 single-response results are historical, not the current outcome. Historical default suite 18,094 passed / 0 failed; earlier failures and unlocated causes remain recorded. No new feature ID/version assigned |
| Roadmap updated | `2027-01-01` — Completed `FEATURE_346` (`v0.8.0`, zero protocol bump; `bc18e8ced..dd58a9384` merged into `KodaX-next-dev` after 3 rounds of `/interrogate`, dual-axis reviews, and `/deslop`) and completed `FEATURE_347` (`v0.8.0`, zero protocol bump; `d8a16ddde..dbbe0ffc6` + dual-axis `code-review`): Embedded Host Context Streamlining, Unified Run-Start Ephemeral Projection, Skill Catalog `S-Lite` & Budget Wrap-Up Hardening (`E01`–`E05`, `P1 + 2A + S-Lite`, amending ADR-112; unified Run-start `prompt.ephemeral` projection + structural fencing, envelope-level `prompt.context` reference deduplication, `kodaxGuidance: 'omit'` `REVIEW SCOPE:` / `Workspace discipline` / `REVIEW BREADTH:` / duplicate termination fixes, empty-catalog `skill` tool hiding, P6 relocation + `S-Lite` 503c `SKILL_CATALOG_INSTRUCTIONS` verified 48/48 vs 48/48 across 6 models / 4 families in `benchmark/skill-catalog-slite.eval.ts`, `runEphemeralBlocks` budget telemetry, `maxProviderAttempts` + `wrapUpOnLastIter` `tool_choice: 'none'` fallback fix, and SDK type/doc alignment). Earlier, `2026-12-24` — Post-`v0.8.0` 1.0 roadmap elevation: promoted `FEATURE_336` from `v0.8.1` to `v1.0.0` (skipping `v0.8.1+` / `v0.9.x` feature slots), moved incremental post-`1.0.0` features into `v1.0.x` (`278, 282, 285` → `v1.0.1`; `300` → `v1.0.2`; `280` → `v1.0.3`), and promoted larger new-capability features to minor versions (`283` → `v1.1.0`; `287` absorbing `105` → `v1.2.0`; `315` → `v1.3.0`). Earlier, `2026-12-23` — No feature ID or status change: `0.8.0-alpha.5` was prepared on `main` (2026-12-23 model catalogs & Kimi K3.2 Flash, RepoIntel TTFT & Host session I/O perf, read/sidecar cache isolation, legacy headerless settings, `git rm --cached`, and Windows async `watchSessions` hardening; Host protocol stays `kodax/2` revision 11), with docs, `CHANGELOG.md`, `docs/release.md` and `kodax_manual` unified to `0.8.0-alpha.5`. Earlier on `2026-12-23`, `0.8.0-alpha.4` was prepared and published on `main` (`kodax/2` revision 11 via ADR-113, Host v2 event-loop/rescan perf, Windows supervisor/archive hardening). Earlier, `2026-12-20` — No feature ID or status change: `0.8.0-alpha.3` was prepared on `main`, with docs, `CHANGELOG.md`, `docs/release.md` and `kodax_manual` unified to `0.8.0-alpha.3`. Earlier, `2026-12-19` — Completed `FEATURE_345` for unreleased `v0.8.0` (`kodax/2` rev 10: Capability-Gated Agent Prompt Surface & Ephemeral Per-Run Reference Context, `T01`–`T04` + dual-axis review fix `8ba15de7a` + post-review fix `34e5934a1` — tool-capability-gated Worker/permission prompts with Script leaf unwrapping, zero-config `git-context`/`project-snapshot` gating keeping `AGENTS.md` `projectRoot`-scoped, and per-Run `input.submit({ prompt: { ephemeral } })` reference context via `ephemeralSuffix` stripped from `pending-inputs`, `run.recover`, `replayOptions`, and child Agents; design record archived in Git history, spec & tickets in `v0.8.0.md`). Earlier, `2026-12-18` — No feature ID or status change: `0.8.0-alpha.2` was prepared on `main`, with docs, `CHANGELOG.md`, `docs/release.md` and `kodax_manual` unified to `0.8.0-alpha.2`. Earlier, `2026-12-16` — Completed `FEATURE_344` for unreleased `v0.8.0` (`kodax/2` rev 9: Exact Runtime Skill Resolution & Conditional Managed Admission, `S01`–`S04` + dual-axis review fix `a5255f38a` + closure fix `fe739a75e` — provenance-verified Skill addressing, shadowing-bypass lookup, length-prefixed content revision on exact paths, `v0.7.94` visibility/eligibility compatibility, read-only `skill.resolve`, and conditional pure-data `input.submit({ skill })`; design record archived in Git history, spec & tickets in `v0.8.0.md`). Earlier on `2026-12-14`, completed all three cross-language Host embedding features for unreleased `v0.8.0` (`341` Shared Host Stdio Bridge `kodax host connect --stdio`, `B01`–`B03`; `342` Multimodal Host Tool Results via `blobId` + `.media` pinning / `VisualObservation` retention on protocol v2 revision 8, `M01`–`M03`; `343` Language-Neutral Host Protocol Contract + Conformance Fixtures, `C01`–`C02`; specs and tickets finalized in `v0.8.0.md`). Earlier on `2026-12-14`, docs, `CHANGELOG.md`, `docs/release.md`, and `kodax_manual` were unified to `0.8.0-alpha.1`. On 2026-12-13, `333` closed as `Completed` for `v0.8.0` (implemented 2026-12-06 in `681a16933`/`fce4e5cff`, dead-UI cleanup finished in `93a8fcc0c`, re-verified 2026-12-13 on `packages/repl` + `tests/ui` and fullscreen/inline `--f333-only` PTY acceptance). On 2026-12-12, `340` completed for v0.8.0. On 2026-12-11, `322` and `262` completed for v0.8.0. The 2026-12-10 post-T15 (`0.8.0-alpha.1`) roadmap review closed `298` and promoted implemented `KodaX-next-dev` features (`312, 313, 316, 321, 323, 324`) to `Completed` (alongside `314` T01–T15 and `319` ADR-110 live MCP progress + resource reads, both completed 2026-12-10); narrowed `v0.8.0` remaining queue after local FEATURE_309 integration to `322` (Host package + `sdk-runtime.ts` split, absorbing `093` and SDK public export surface cleanup), `262` (npm 12 install security + automatic GitHub OIDC npm publish after Release), and `333` (REPL interaction & visual unification); moved `336` to `v0.8.1`, `278/282/285` to `v0.8.2`, `300` to `v0.8.5`, lightweight `280` to `v0.8.6`, `283` to `v0.8.7`, merged `287 + 105` (Virtual Provider Composition: Advisor & MoA) to `v0.8.8`, and `315` to `v0.8.25`; reviewed out / absorbed 9 obsolete items (`225` → `333+322`, `093` → `322`, `105` → `287`, and cancelled `288, 265, 030, 007, 113, 139`). |
| Artifact SDK | `2026-10-15` — complete preparation/evidence-read SDK and existing Host bridge shipped in `v0.7.97-alpha.5`; PDF/image/SVG, candidate DOCX, local HTML/SMIL backends; bundle acceptance requires prepared Chromium; [actual contract/support](ARTIFACT_SDK.md), [design](features/v0.7.97.md#feature_301-managed-artifact-sdk-and-ppt-review-loop) |
| Total tracked features | `131` |
| InProgress | `0` |
| Planned | `9` |
| Completed | `106` |
| Reviewed out of active roadmap | `16` (`108, 231, 232, 235, 238, 244`; `279` absorbed into `323`; `225` absorbed into `333+322`; `093` absorbed into `322`; `105` absorbed into `287`; `288, 265, 030, 007, 113, 139` cancelled) |
| Tracked feature IDs | `007, 030, 093, 105, 108, 113, 139, 174, 211, 221, 224, 225, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 251, 252, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262, 263, 265, 266, 267, 268, 269, 270, 271, 272, 273, 274, 275, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 286, 287, 288, 289, 290, 291, 292, 293, 294, 295, 296, 297, 298, 299, 300, 301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 313, 314, 315, 316, 317, 318, 319, 320, 321, 322, 323, 324, 325, 326, 327, 328, 329, 330, 331, 332, 333, 334, 335, 336, 337, 338, 339, 340, 341, 342, 343, 344, 345, 346, 347` |
| Archive cutoff | Shipped / canceled / absorbed / shelved items through `v0.7.49` are archived. |

### 一览表

| Status | Count | Feature IDs | Next checkpoint |
|---|---:|---|---|
| Completed | 106 | `347, 346, 345, 344, 343, 342, 341, 333, 340, 262, 322, 309, 324, 323, 321, 319, 316, 314, 313, 312, 298, 339, 338, 337, 335, 334, 332, 330, 331, 329, 328, 327, 326, 325, 320, 318, 307, 317, 311, 310, 308, 306, 305, 304, 303, 302, 301, 299, 297, 295, 296, 294, 293, 292, 291, 290, 289, 286, 284, 281, 277, 276, 263, 275, 274, 273, 272, 271, 270, 266, 269, 268, 267, 260, 261, 259, 258, 253, 254, 255, 256, 257, 228, 251, 252, 250, 248, 249, 247, 246, 245, 243, 242, 241, 233, 240, 239, 224, 221, 174, 211, 237, 229, 230, 234, 236` | `298` closed (shipped in `v0.7.97`); `312, 313, 316, 321, 323, 324` promoted to `Completed` (2026-12-10, ready for `v0.8.0-alpha.1`; `323` manual checklist enters `v0.8.0` verification); `314` (`0.8.0-alpha.1`, T01–T15 done) and `319` (ADR-110, rev 7) completed 2026-12-10; `309`, `322`, and `262` (Trusted Publisher configured for OIDC release) completed 2026-12-11; `325–335, 337–344` completed and merged into `main` for `v0.8.0-alpha.1` (`333` implemented `681a16933`/`fce4e5cff`, re-verified 2026-12-13, manual release checklist enters `v0.8.0` verification); `345` completed 2026-12-19 (`kodax/2` rev 10, `T01`–`T04` + `8ba15de7a` + `34e5934a1`); `346` completed 2027-01-01 (`H01`–`H06` + hardening/deslop `bc18e8ced..dd58a9384`, ADR-115, zero protocol bump); `347` completed 2027-01-01 (`E01`–`E05` + dual-axis review `d8a16ddde..dbbe0ffc6`, ADR-112 amendment, zero protocol bump). |
| InProgress | 0 | — | — |
| Planned, `v1.0.0` | 1 | `336` | `336`: Rewind with workspace file checkpoints and safe rollback (R01–R06; promoted from `v0.8.1` to `v1.0.0` on 2026-12-24). |
| Planned, `v1.0.1` | 3 | `278, 282, 285` | Re-baselined on v2 Host & current architecture: `278` (AskUser history projection over v2 `SessionView` + TUI v2), `282` (bounded active user-query ledger + emergency physical-capacity compaction), `285` (capability-aware same-provider Auto classifier model selection + `autoMode.classifierModel` v2 forwarding). |
| Planned, `v1.0.2`–`v1.0.3` | 2 | `300, 280` | `v1.0.2`: `300` (Git consolidation + macOS preflight & home-dir TCC popup audit). `v1.0.3`: `280` (lightweight: remaining large built-in tool schema compression + LSP 9→3 consolidation). |
| Planned, `v1.1.0`–`v1.3.0` | 3 | `283, 287, 315` | Minor-version feature milestones: `v1.1.0`: `283` (local hybrid session history retrieval + adaptive LLM rerank); `v1.2.0`: `287` (Virtual Provider Composition: Advisor & MoA, absorbing `105`, updated for Host v2 + credential leases); `v1.3.0`: `315` (AG-UI 1.0 adapter in front of the v2 Host). |
| Reviewed out (2026-07-12 & 2026-12-10) | 16 | `244, 231, 235, 238, 232, 108, 279, 225, 093, 105, 288, 265, 030, 007, 113, 139` | Historical 2026-07-12 review (6) + `279` (absorbed into `323`) + 2026-12-10 post-T15 roadmap review (9: `225` → `333+322`, `093` → `322`, `105` → `287`, and cancelled `288, 265, 030, 007, 113, 139`). |

> v0.7.49 / v0.7.50 workflow split：`FEATURE_217` remains the human-facing workflow mode. Manual testing reopened required UI/UX and reliability deltas inside [v0.7.49](features/v0.7.49.md#13-v0749-completion-delta): bounded live progress with phase index / running 智能体 wording / preserved progress row / elapsed time / completed-child token usage, localized assistant-style launch notes, result-bearing child-agent digests or folded long-report notices, non-`info` agentic transcript, clear separation between `finished/spawned` progress and lifetime `maxAgents` cap, final synthesis, generated final-result contract lint, implicit `tokenBudget` stripping, generated task-command crash hardening, tighter AMAW invocation policy, wait timeout propagation, no default total workflow wall-clock timeout, terminal cleanup for un-awaited children, accurate template read/write metadata, capsule min-version preflight, manual run cleanup controls, and the closed minimal saved-workflow named reuse delta (`/workflow <savedName>` plus `/workflow rerun <runId|savedName>` with help/completion). `FEATURE_229` in v0.7.50 is the platform layer: it standardizes the same process as agent-layer snapshot/events, SDK subscription/polling, Space-style host policy and lifecycle controls, terminal-state helpers, workflow identity/lifecycle controls beyond named reuse (`display name | revise | rename | revision provenance`), REPL-as-consumer rendering, conservative retention, and durable source/provenance/resultSummary persistence; it is not the first implementation of the user-visible UX.

### 各版本待做分布

| Version | Planned features |
|---|---:|
| `v0.7.54` | `0` |
| `v0.7.55` | `0` |
| `v0.7.56` | `0` |
| `v0.7.57` | `0` |
| `v0.7.59` | `0` |
| `v0.7.61` | `0` |
| `v0.7.62` | `0` |
| `v0.7.63` | `0` |
| `v0.7.64` | `0` |
| `v0.7.65` | `0` |
| `v0.7.66` | `0` |
| `v0.7.67` | `0` |
| `v0.7.68` | `0` |
| `v0.7.69` | `3` |
| `v0.7.70` | `0` |
| `v0.7.71` | `0` |
| `v0.7.72` | `2` |
| `v0.7.73` | `1` |
| `v0.7.74` | `2` |
| `v0.7.75` | `0` |
| `v0.7.76` | `0` |
| `v0.7.77` | `2` |
| `v0.7.78` | `3` |
| `v0.7.79` | `3` |
| `v0.7.80` | `0` |
| `v0.7.81` | `0` |
| `v0.7.82` | `0` |
| `v0.7.83` | `0` |
| `v0.7.84` | `0` |
| `v0.7.85` | `0` |
| `v0.7.86` | `0` |
| `v0.7.87` | `0` |
| `v0.7.88` | `0` |
| `v0.7.89` | `2` |
| `v0.7.90` | `0` |
| `v0.7.91` | `0` |
| `v0.7.92` | `0` |
| `v0.7.93` | `0` |
| `v0.7.94` | `0` |
| `v0.7.95` | `0` |
| `v0.7.96` | `0` |
| `v0.7.97` | `0` |
| `v0.7.98` | `0` |
| `v0.7.99` | `0` |
| `v0.8.0` | `1` |
| `v1.0.0` | `1` |
| `v1.0.1` | `3` |
| `v1.0.2` | `1` |
| `v1.0.3` | `1` |
| `v1.1.0` | `1` |
| `v1.2.0` | `1` |
| `v1.3.0` | `1` |

> Release cadence rule: every `v0.7.x` feature-bearing release normally leaves
> the next two patch versions for debug/patch releases. `v0.7.55` is intentionally
> left without a planned feature so it can be used for the temporary emergency
> release. `FEATURE_239` and `FEATURE_240` both moved to `v0.7.56`.
> `FEATURE_233`, `FEATURE_241`, `FEATURE_242`, and `FEATURE_243` shipped in
> `v0.7.57`; `v0.7.58` shipped 2026-07-02. `v0.7.59` (2026-07-03) shipped
> `FEATURE_248` (AMAW mode-level orchestration directive) + `FEATURE_249` (AMA
> natural-language workflow activation) as a rollup on top of the Space SDK R1-R6
> hardening and ark-coding lineup refresh.
>
> **Historical 2026-07-04 reschedule, superseded for active targets by the
> 2026-07-08 cadence update below**: at user request, every planned `v0.7.x`
> feature at `v0.7.60` and later was temporarily pushed back 3 minor versions,
> except `FEATURE_250` (stays `v0.7.60`) and `FEATURE_251` (stays `v0.7.61`).
> That temporary mapping is retained only as release-cadence history; use the
> 2026-07-08 cadence update below for every active target.
>
> **Historical 2026-07-08 runtime cadence update, superseded for future
> feature assignments by the 2026-07-12 roadmap review below**:
> `FEATURE_253`, `FEATURE_254`, and
> `FEATURE_255` reserve `v0.7.64`, `v0.7.65`, and `v0.7.66` for the KodaX
> runtime migration sprint: embedded runtime contract, host migration/control
> plane hardening, and local daemon. `v0.7.67`, `v0.7.68`, `v0.7.69`, and
> `v0.7.70` are reserved as feature-free runtime stabilization / bugfix slots.
> At that time, the previous `FEATURE_244` and `FEATURE_231` reschedule was:
> `244` +
> `231` + `235` -> `v0.7.75`, `238` -> `v0.7.80`, `232` -> `v0.7.85`,
> `105` -> `v0.7.90`, `108` -> `v0.7.95`, and `225` -> `v0.7.100`. All
> v0.8.x features remain unchanged.
>
> **2026-07-10 runtime release rollup**: the v0.7.64 and v0.7.65 development
> slots were not cut as standalone tags. FEATURE_253, FEATURE_254, and
> FEATURE_255 release together in v0.7.66 after the final context/tool exposure
> eval and release audit. The already implemented FEATURE_256 and FEATURE_257
> isolation follow-ups are also delivered early in v0.7.66; their former
> v0.7.71/v0.7.72 slots return to stabilization capacity.
>
> **2026-07-07 patch release**: `v0.7.63` is a no-planned-feature-slot
> patch/stability release for SDK session boundary hardening, deterministic
> transcript fixtures, `/reload` extension rediscovery, and feature-design index
> cleanup. After the 2026-07-08 cadence update, every slot before `v0.7.75`
> remains available as debug/patch buffer.
>
> **2026-07-09 runtime design addendum**: `FEATURE_254` now explicitly absorbs
> session-scoped runtime settings, stable rich-UI event payload families,
> config-boundary rules, runtime input/artifact parity, session-operation
> parity, daemon-prep permission/replay hardening, and the Hermes-like
> agent-performance/context-budget plane: runtime budget snapshots, tool
> exposure planning, portable `tool_search` / `tool_describe` / `tool_call`
> bridge semantics, skill/MCP metadata budgets, context-aware tool-result
> budgets, compaction anti-thrashing, small-window behavior, and report-only
> guardrails before pruning is enabled. `FEATURE_255` now explicitly absorbs
> daemon config/admin APIs, MCP/custom-provider admin APIs, command/skill
> catalogs, artifact upload/reference APIs, protocol initialization/versioning,
> protocol schemas, client identity/capabilities, session settings/history
> operations over transport, deterministic multi-client permission semantics,
> and daemon transport/diagnostics for the same context-budget/tool-exposure
> plane. No new feature ID or release slot is added.
>
> **2026-07-10 isolation follow-up (delivered early in v0.7.66)**: concrete SDK
> embedder demand added optional Worker-hosted embedded Runtime + hard disposal
> (FEATURE_256) and constructed-handler Worker fault isolation (FEATURE_257).
> Release review proved capability/configuration fail-closed behavior in all
> three Runtime forms and that constructed-handler revoke drains active/queued
> calls without Worker resurrection. Worker isolation remains explicitly not an
> untrusted-code sandbox and adds no generic arbitrary-code execution service.
>
> **2026-07-10 external-agent + build-loop efficiency exception**: two bounded
> features consume the first stabilization slot, `v0.7.67`. `FEATURE_258`
> delivers the protocol-neutral, host-injected executor plane, dispatchable
> catalog, task ledger, Worker child bridge, Workflow target, and
> Embedded/Daemon API. `FEATURE_259` applies a measured cost-discipline pass to
> the same multi-agent surface: truthful/smaller resident prompts, explicit
> tier intent, focused child/review handoffs, consolidated scope review, and
> conditional digest reuse. It adds no orchestration framework, model-price
> router, or protocol adapter. Concrete A2A, MCP Tasks, and governed HTTP
> adapters remain separate follow-ups so core KodaX does not acquire protocol
> SDK dependencies or overstate cancel/recovery semantics. At that point,
> `v0.7.68`-`v0.7.70` remained stabilization slots, and no third feature was
> planned for `v0.7.67`.
>
> **2026-07-11 Memory Agent schedule exception**: at explicit user direction,
> `FEATURE_260` consumes `v0.7.68`. It extends the released F228 Memory Control
> Plane with zero-wait proactive recall, bounded Outcome Digests, staged
> evidence-backed learning, exact cross-session applicability, cache-safe
> ephemeral reminders, and a thin experimental agent-layer `MemoryAgent` SDK.
> `v0.7.69`-`v0.7.70` remained stabilization slots until the Learning Center
> correction recorded below.
>
> **2026-07-12 post-v0.7.70 roadmap review**: the active `v0.7.x` roadmap now
> follows ADR-052. Memory carries facts/preferences/constraints, Skills carry
> reusable methods, Extensions carry repeated deterministic executable
> capability, and Workflows remain on-demand execution primitives rather than a
> learned carrier. `FEATURE_244`, `231`, `235`, `238`, `232`, `105`, and `108`
> leave the active roadmap. `FEATURE_266` establishes the shared Learning
> Center/control plane in `v0.7.70`; `FEATURE_263` closes the released F224
> Skill Loop in `v0.7.75`; deterministic Extension work remains explicitly
> user-authored; `FEATURE_265` consolidates Hermes-parity work efficiency and
> coding assurance in `v0.7.85`. `v0.7.90` and `v0.7.95` return to stabilization
> capacity. `FEATURE_225` remains the bounded final cleanup in `v0.7.100`.
>
> **2026-07-12 Learning Center correction**: `FEATURE_266` now consumes
> `v0.7.70`. It establishes the shared agent-layer Learning Center, Learned
> Capability Area, durable lifecycle/events/client cursors, human-readable
> names, Runtime SDK parity, and real Ink/classic notification placement before
> F263 authors learned Skills. It does not add a Workflow Loop, Skill reviewer,
> or Extension generator. The learning sequence is now F260 (`v0.7.68`) ->
> F266 (`v0.7.70`) -> F263 (`v0.7.75`) -> F265 (`v0.7.85`).
>
> **2026-07-13 A2A product/config closure**: `FEATURE_267` remains the same
> bidirectional A2A Feature, now explicitly including the missing no-TypeScript
> CLI/config/Runtime product surface and the ability to bind one admitted
> `~/.kodax/agents/<name>.md` through an owner-side, revision-pinned Runtime
> service. The completed design correction treats A2A as a general task-Agent
> surface—documents, presentations, databases, MCP, approved automation and
> Agent orchestration—while ACP owns coding workspace/editor/terminal
> collaboration. It binds trusted Runtime Skills (including
> `~/.agents/skills`), separates internal Skills from public Agent Card skills,
> and layers native tools, product-managed services, trusted narrow Extension
> tools, exact MCP allowlists, and exactly admitted isolated Skill scripts under a
> structured deployment `toolPolicy`. The isolation correction now makes this
> concrete rather than pluggable: `skillScripts` is a default-empty map from
> exact Skill names to exact `scripts/...` entrypoints. Skill instructions/resources
> remain usable with process denied,
> and admitted checked-in scripts use one exact-version, privacy-reviewed ASRT
> adapter with no Extension backend registry, credential injection, TLS MITM,
> ambient SRT settings, runtime download, or host-shell fallback. Managed
> context workspaces default below `~/kodax_a2a_server_workspace`; optional
> fixed resource roots remain host-selected. ASRT is local process containment,
> while hostile multi-tenant serving requires an outer container/VM. New
> `FEATURE_268` shares `v0.7.69` as its bounded substrate: one user-level file
> each for MCP, A2A, and Extensions, canonical core/MCP/A2A/Extension templates,
> migration, actual live reconciliation, last-known-good reload, and explicit
> restart-required status for inbound Agent/Skill/tool-policy/workspace binding
> changes. User `a2a.json` intentionally contains independent outbound `agents`
> and inbound `server` sections; no project integration scope is added.
> It adds neither one-file-per-link storage nor a generic plugin/config
> framework;
> `FEATURE_266` remains planned for `v0.7.70`.
>
> **2026-07-13 F267/F268 joint implementation checkpoint**: the bounded code
> path is complete and jointly verified with 158 focused tests at 80.55% line
> coverage, 9689/9689 full-suite assertions in 810 files, full TypeScript/
> bundle/DTS/template checks, npm dry-run contents, and four real daemon CLI
> smoke tests. The current Windows host correctly reports ASRT setup-required
> until its explicit one-time sandbox account provisioning is performed; there
> is no host-shell fallback. At this checkpoint both Features remained
> InProgress for independent A2A/TCK and cross-platform release evidence; the
> later v0.7.69 release closed the bounded implementation status without
> claiming official-TCK certification. Their original product paths are implemented; the F269
> insertion additionally requires the cross-Feature operation/revision
> integration recorded in the v0.7.69 design before they can ship together.
>
> **2026-07-16 F267/F268 standards-authentication and activation closure**:
> the v0.7.69 feature design now records this post-release amendment, implemented
> in the v0.7.71 patch; older v0.7.69 binaries did not contain these
> later OAuth profiles. KodaX outbound can obtain short-lived
> access tokens from an external Authorization Server with OAuth 2.0 Client
> Credentials; KodaX inbound can validate RFC 9068 JWT access tokens as a
> Resource Server. KodaX does not sign or issue production tokens. The same
> user-level `a2a.json` keeps every third-party declaration and adds one hot
> `agents.<name>.enabled` desired-state switch, managed by `a2a enable|disable`.
> Running owners apply disables/removals before network preparation, reconcile
> only source-owned changed/drifted entries, fence authority changes before
> parallel discovery, retry failed same-revision activation, preserve durable
> registration writes, and never cancel already admitted tasks. Card-level and
> Skill-level security requirements, token/interface origin separation,
> complete executor revisions, exact issuer/scope validation, compare-and-clear
> token refresh, and reflected-token redaction across successful/error/SSE paths are part of the
> closure; groups, schedules, priorities, and a second runtime-only switch are
> deliberately not added.
>
> **2026-07-13 shared-daemon priority insertion**: `FEATURE_269` joins
> `v0.7.69` as a third Critical Feature without automatically moving
> `FEATURE_267` or `FEATURE_268`. It closes the released F255 gaps required
> by Space v0.1.32's default Coder migration: atomic session observation and
> resync, durable operation ordering/idempotency, transport-safe AskUser and
> permission concurrency, run/provider-scoped Space credential brokerage,
> immutable run-bound Host Tools, explicit unknown/interrupted recovery, and a
> shared daemon/inline Coder owner fence with sticky rollback. Partner remains
> private embedded and Space Artifact remains Space-owned. The three
> v0.7.69 Features keep separate release gates so product can explicitly
> reschedule F267/F268 later without weakening F269.
>
> **2026-07-14 adaptive collaboration insertion**: `FEATURE_270` joins
> `v0.7.70` beside F266. It replaces KodaX's overlapping one-shot child,
> Workflow-local, and external-task collaboration authorities with one
> Runtime-owned actor tree and scheduler. AMA gains feedback-driven Agent
> delegation and recursion under the Codex V2 default of four total session
> slots including a reserved Root lane (three active non-root turns), explicit
> `AgentLimitReached` without a hidden capacity queue, direct-parent
> completion, reusable Actor identities with separate Turn lifecycles,
> safe-boundary follow-up, interruption, a root-owned work budget, and a
> canonical Ultra-aligned collaboration surface. F270 retires AMAW and F248's
> complexity-driven Workflow directive, leaving AMA as the single adaptive
> multi-Agent mode.
> F249's explicit natural-language Workflow request plus `/workflow`,
> `/review --workflow`, named, and SDK execution remain available; task
> complexity alone never activates Workflow in either prompt or tool-description
> bytes. Released Workflow product capabilities remain while their declared
> pending steps stay protocol state and child execution moves to the unified
> control plane; post-F270 use determines later retirement or evolution. The old
> model-visible task tool names are superseded rather than kept as a second
> orchestration system, and F269's released owner/recovery schema is a hard ship
> prerequisite.
>
> **2026-07-15 patch deferral**: `FEATURE_266` and `FEATURE_270` move together
> from `v0.7.70` to `v0.7.71` so `v0.7.70` remains a bounded, feature-free patch
> release. Scope, priority, dependencies, and acceptance criteria are unchanged.
> This schedule correction supersedes the earlier `v0.7.70` target references
> above without rewriting their historical record.
>
> **2026-07-16 second patch deferral**: `FEATURE_266` and `FEATURE_270` move
> together again from `v0.7.71` to `v0.7.72`. Their scope, priority,
> dependencies, and acceptance criteria remain unchanged. This is the current
> target and supersedes the 2026-07-15 `v0.7.71` assignment.
>
> **2026-07-15 F269 embedder patch**: the feature-free `v0.7.70` patch fixes
> logical daemon client accounting and adds a public, revisioned, atomic
> daemon-to-inline rollback contract. Process-distinct automation proves
> `1 -> 2 -> 1` clients, stale-commit rejection, detach-only `close()`, and two
> daemon/inline owner cycles. F269 remains assigned to `v0.7.69`; this is a
> compatibility fix, not a new Feature or a reschedule of F266/F270.
>
> **2026-07-15 v0.7.70 release hardening**: issues 161-164 close MCP physical-
> capacity/cache/pagination and multilingual zero-match defects, plus A2A
> provider-default, endpoint-trust, task-lifecycle, artifact, and protocol gaps.
> The release also begins the KAI-FCL-1.0 license boundary. These are bounded
> compatibility, correctness, and distribution changes; they do not add a new
> Feature or move F266/F270 back into this patch slot.
>
> **2026-07-17 v0.7.71 patch release**: issues 165 and 166 make packaged/asar
> Electron daemon auto-start execute through a bootstrap-only Node boundary,
> prevent a second GUI launch, scrub Electron Node mode before daemon and user
> child code loads, and document the `RunAsNode` fuse/attach-only boundary.
> Windows CRLF template checks are also normalized. The patch additionally
> carries the post-release F267/F268 OAuth/activation closure, Issues 167-170
> hardening, explicit stopped-server durable-owner migration, concurrent A2A
> admission, bounded executor/daemon lifecycle, and the public Kimi K2.7 plus
> Kimi For Coding K3 capability refresh. No new Feature ID enters the slot;
> F266/F270 remain scheduled together for v0.7.72.

> **2026-07-19 v0.7.73 first-run setup insertion**: `FEATURE_271` makes a
> fresh interactive CLI installation recoverable without requiring users to
> discover provider aliases, config-file schema, and environment-variable names
> from an eventual failed model call. It is intentionally coupled in release
> timing, but not in authority, with the Auto LLM classifier-model patch: the
> setup flow writes only non-secret provider/model configuration; Runtime Auto
> LLM continues to fail clearly when no valid classifier model is available.
> No API key is entered, persisted, or exposed by the wizard.
> The original implementation slice completed on 2026-07-20 after the matching 1.625 MB historical
> tool-result regression was bounded at the classifier API, implicit Auto LLM
> ownership was corrected, the four-call GLM-5.2 diagnostic probe completed,
> and the full 10,321-test suite passed. F271 was reopened the same day to close
> the public typed-settings resolver, Runtime speculative-window parity,
> capability-v3 daemon negotiation, and prompt-free sideQuery/guardrail
> diagnostics before release.
>
> **2026-07-12 F225 early cleanup slice**: the Classic readline
> reverse-video StatusBar was proven write-only (`update()` calls with no
> production `show()`/`toggle()`), internal-only, and independent of the live
> Ink StatusBar and Runtime SDK. Its module, dead-only tests, allocation,
> updates, and cleanup calls were removed. The auto-mode guardrail returns to
> its documented lazy first-use construction. F225 remains InProgress because
> the broader current-HEAD cleanup is still planned for `v0.7.105`.
>
> **2026-07-11 emergency session-recovery exception**: `FEATURE_261` is a
> bounded v0.7.67 corrective enhancement prompted by Issue 149. It replaces
> bare `-r` auto-resume with a searchable/paged TUI, adds SDK surface/cursor
> session listing, hides non-resumable zero-message placeholders, and provides
> preview-first reversible cleanup. It does not consume a new roadmap slot.
>
> **2026-07-12 v0.9.0 supply-chain security reactivation**: `FEATURE_262`
> reuses the otherwise empty `v0.9.0` milestone for npm 12 install-time
> security and npm trusted publishing. This does not move any feature out of
> the archived `v0.9.5` staging history. The feature keeps Node 20 runtime
> support, proves that KodaX builds without dependency lifecycle scripts, and
> migrates npm publication from long-lived/bypass-2FA credentials to GitHub
> Actions OIDC before the January 2027 publishing cutoff.
>
> **2026-07-23 F263 schedule adjustment**: at user direction, `FEATURE_263`
> moves from `v0.7.75` to `v0.7.77`. `v0.7.75` and `v0.7.76` are therefore
> feature-free stabilization / bugfix slots. `FEATURE_265` and
> all later roadmap targets remain unchanged. This supersedes only the active
> F263 target in the 2026-07-12 notes; their historical reviewed-out decisions
> remain unchanged.
>
> **2026-07-24 F274 quality-strategy insertion**: at user direction,
> `FEATURE_274` enters `v0.7.76`, superseding only the statement above that
> `v0.7.76` is feature-free. It gives AMA a shared six-pattern adaptive
> problem-solving playbook, Runtime-derived `PatternTrace`, and Sidecar-aligned
> quality judgment without reintroducing complexity-driven Workflow activation,
> a fixed Agent topology, or a second quality gate. `v0.7.75` remains the
> feature-free SDK stabilization candidate; F263 and later targets do not move.
>
> **2026-07-25 F274/F263 one-version delay**: at user direction,
> `FEATURE_274` moves from `v0.7.76` to `v0.7.77`, and `FEATURE_263` moves from
> `v0.7.77` to `v0.7.78`. `v0.7.76` returns to a feature-free stabilization /
> bugfix slot. `FEATURE_265` and all later roadmap targets remain
> unchanged. This supersedes only the active targets established by the two
> schedule notes immediately above.
>
> **2026-07-25 F275 governed-intervention insertion**: at user direction,
> `FEATURE_275` joins `v0.7.77` without moving F274. It replaces F260's
> timing-ineffective semantic prefetch with sparse post-event intervention,
> while F228 remains the sole durable memory authority. Core primitives are
> landed, including source-aware candidate admission, trigger-aware pinning,
> and run-loop ordering regression. F274 engineering and frozen experiment
> contracts are also landed. The paid release evaluation completed with a
> joint `SHIP` decision; no task-effect improvement is claimed.
>
> **2026-07-28 F276 setup onboarding completion**: `FEATURE_276` joins
> `v0.7.78` to make first-run setup initialize and explain the complete split
> configuration surface. It keeps active `config.json` strict JSON, puts the
> split-path pointer on the first line of `config.example.jsonc`, adds the
> custom-only wizard and shared CLI/REPL guide, and never overwrites an
> existing active file or template.
>
> **2026-07-28 F277 Auto[LLM] permission correction**: `FEATURE_277` joins
> `v0.7.78` to separate deterministic permission decisions, LLM danger review,
> user approval, and optional ASRT execution containment. Exact safe reads and
> workspace/temp mutations no longer depend on classifier latency or sandbox
> activation; setup entrypoints proactively prepare the platform sandbox.
>
> **2026-07-29 F278 durable AskUser history projection**: `FEATURE_278` joins
> `v0.7.80` to expose AskUser questions and answers as a compact structured SDK
> projection and a distinct REPL history module. It derives from the canonical
> `tool_use` + `tool_result` pair, survives normal session resume without a
> second store, and deliberately avoids a new UI-history union member,
> `InkREPL.tsx` state, Session schema migration, or Runtime event change.
>
> **2026-07-29 Extension self-learning removal**: the proposed automatic
> Extension learning loop is deleted from the roadmap. Extension complexity,
> authority, dependencies, state, and verification cost vary too widely for one
> reliable generic self-learning path. Extension authoring remains an explicit
> user-directed coding task. `v0.7.80` now contains F278 and the independently
> scoped F279.
>
> **2026-07-30 F279 same-Runtime root Task messaging**: `FEATURE_279` joins
> `v0.7.80` after the Codex/KodaX collaboration review. F270/F273 already cover
> the complete same-Session Actor tree, so F279 addresses the missing
> Runtime-authenticated root Session-to-Session route while treating its
> persistence/Runner/ownership work as a primary v0.7.80 change. It reuses the target
> root's durable Actor mailbox, safe-boundary Runner delivery, stable pending
> IDs, and post-transcript acknowledgement; it does not merge Actor trees,
> create a second bus/store, impersonate user input, or auto-start an idle
> target Run. v1 is root-only, same canonical project/Runtime, bounded
> single-recipient messaging; desktop task routing/UI labels, cross-process
> standalone delivery, handoff, wait/read receipts, broadcast, and remote A2A
> remain out of scope.
>
> **2026-08-01 F282/F283 long-Session continuity design**: `FEATURE_282`
> replaces ADR-057's unbounded active all-query residency with a bounded recent
> exact-query projection while preserving every genuine query in canonical
> durable lineage. It upgrades the existing CAP-028/CAP-062 path into one
> mandatory, capability-aware, durable physical-capacity emergency transaction;
> no second rail, vector index, or 64K admission gate is added. Public guidance
> recommends at least 64K and classifies smaller windows as high-risk/
> best-effort. Each F282 checkpoint also carries a bounded lossy Query Digest
> updated from the previous digest plus a bounded consecutive exact backlog
> through the active archive boundary; it never resends all historical queries on every
> compaction, and exact lineage/search/read remain authoritative. `FEATURE_283`
> remains independent: builtin history search gains local BM25-style/character
> n-gram recall plus adaptive bounded `sideQuery()` expansion/rerank when
> lexical confidence is insufficient. LLM assistance is builtin, not an
> Extension. Only a future optional local embedding/dense layer uses the
> existing Extension wrapper seam; embeddings, external services, and vector
> databases are not v0.7.80 dependencies.
>
> **2026-07-30 F280 cache-stable prompt/tool optimization**: `FEATURE_280`
> was targeted at `v0.7.79` and was explicitly rescheduled to `v0.7.81` on
> 2026-08-03 to reduce real multi-turn model cost without weakening
> tool selection, arguments, permissions, recovery, or cache reuse. It freezes
> stable prompt/tool projections per task, bounds built-in discovery results,
> adds a qualified exact/unique MCP call-ready fast path, and evaluates
> 6.5/6.0/5.5k compact tool projections with the direct-callable set unchanged
> before any separate exposure experiment; 5/4.5k remain pressure candidates.
> The first KodaX/Claude Code/Codex/Hermes inventory audit found that KodaX's
> 78-definition registry is not itself the cost defect, while its ordinary
> 59-67 model-visible surface is materially broader. The design therefore
> prioritizes stable compact projections and additive, run-frozen exposure over
> aggressive all-family merging. A complete 78-to-Codex crosswalk further
> adopts registry/projection separation, hidden compatibility aliases,
> canonical Ask input, and no-unlock search history; Codex-like plan, persistent
> shell session, patch, namespace, and code-mode surfaces remain independently
> gated challengers.
>
> **2026-07-30 F105 parity-first virtual Provider decision**: `FEATURE_105`
> returns in `v0.7.90` as a faithful KodaX adaptation of Hermes Agent's
> Mixture-of-Agents virtual Provider. `moa:<preset>` behaves as one logical
> provider/model while tool-free reference slots run concurrently and one
> configured aggregator remains the acting, streaming, tool-capable model.
> Scope includes presets, `/moa` one-turn use, session/SDK selection,
> `user_turn | per_iteration | every_n:N` cadence, exact retry/cache behavior,
> partial failure, abort/late accounting, privacy, physical provider/model cost,
> effective aggregator capability/cache/replay identity, auxiliary unwrapping,
> and recursive-MoA rejection. The previous planner/role-router/Decision-Packet
> redesign is withdrawn as an architectural regression. Post-parity research
> into Self-MoA, roles, structured evidence, blind aggregation, and learned
> routing remains unplanned; no superiority claim is part of F105.
>
> **2026-08-01 F105 architecture contract approved**: the MoA implementation
> belongs in `@kodax-ai/agent`, while `@kodax-ai/llm` adds only neutral
> effective-target, prepare/rebase, and physical-call contracts. Existing Root
> and managed loops prepare once before context compaction and rebase the same
> guidance afterward; this is a Provider lifecycle hook, not a restored planner
> stage. Cadence/result-cache state and an idempotent physical-call ledger are
> keyed by stable logical context inside the session rather than Provider
> instance lifetime. Local reference-result reuse and physical Provider
> KV/prompt-cache usage are specified and measured as separate cache layers.

---

## 进行中的 Feature

| ID | Title | Category | Priority | Planned | Design |
|---|---|---|---|---|---|

---

## FEATURE_302 implementation (shipped in v0.7.97-alpha.12)

`v0.7.97` FEATURE_302 (first planned under `v0.7.99`) including T12-H/I is **Completed for implementation and offline acceptance** on
the accepted parity history; J has now integrated that history into local `KodaX` main and the
design submodule. Released: **`v0.7.97-alpha.12`**.
T01–T12 include the full declared provider/API/OAuth and operation inventory, native cloud
protocols, identity/history/cache/tool compatibility, hidden Key setup, unified file credentials
and actual Space provider/stable-client-secret migration including H (`437cac7d`) and I (`da531f0a`). Existing aliases/config/env
and KodaX route-specific optimizations remain. I integrates committed local main `0fa38e5b2`, preserving
both histories and the latest Host/profile/recovery contracts. Historical I: Root full **18,747**, published **71**,
historical cutover/real alpha.11 Host upgrade **4**; Space complete **4,531**, credential/Host slices
and two actual Electron IPC/restart tests passed. The H coverage evidence remains historical.
Both review axes have zero remaining findings. This does not certify live account entitlements,
all service models, macOS/Linux legacy-vault migration, or a production Space installer.
See [design](features/v0.7.97.md#feature_302-independent-llm-provider-parity) and
[final evidence](test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md#t12-j-local-main-integration--2026-10-31).
I left the original workspaces untouched; J's authorized local main update is recorded below.
Keep the separate design gitlink with Root and retain Space's commits on its independent branch.
Publish/pin the paired SDK before production packaging.

J main checkpoint `9674047c` also retains the other chat's `a9587af7e` MCP/Skill merge. Actual main
install/build/typechecks and complete source regression passed **18,777** tests; 3,267 source and
262 build files retained identical bytes. Main/design were advanced only with clean/ancestry checks.
Final frozen package **80** and historical/real-alpha.11 Host gates **4** passed; the same source
and build fingerprints remained unchanged throughout. See the J guide for exact checkpoints.
Space stays independently at `da531f0a`; its historical I counts do not certify a newly paired
Space build. No push/publication.

## v0.7.97 Release Record

`v0.7.97` is the stable release of the v0.7.97 line. It finalizes the
alpha, beta and rc candidates through rc.11 and carries three groups of fixes
backported from `KodaX-next-dev` after rc.11: the credential, Skill and
state-directory fixes (Issues 444-447, ADR-091 amended); the Windows shell,
loop circuit-breaking, compaction, Script folding and runaway-stream
hardening; and the prompt-cache stabilization, which keeps a Session's tool
list unchanged, lets compaction reuse the cached prefix and adds
`baseProvider` and `cacheAffinityKey`. It also keeps Session-view notices
ahead of their output, loads extensions only after the daemon owns its slot
and rebuilds per-Session MCP servers in parallel. Beyond rc.11 it adds only
optional surface: the `context.allowBackgroundShell` Run option and
`cacheAffinityKey` on `session.create` for SDK hosts, and `baseProvider` on a
custom provider; on the command
line, `kodax execpolicy check` takes `--permission-mode` instead of
`--mode`. A tripped loop circuit breaker reports its reason only in the
Runner result, so the managed Run completes with no separate signal reason
(Issue 480, open). The breaker decides progress by tool name, so a tool
that an embedder, an extension or a Host lease adds never resets its count
(Issue 481, open). Automatic compaction sends its summary instruction only
through the ephemeral suffix, which a runtime-registered Provider may not
lower onto the wire (Issue 482, open). Every v0.7.96 stable and v0.7.97-alpha.1 through rc.11
client contract is retained. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). The CI/Release in-place upgrade gate keeps
the published rc.10 tarball: an rc.10 Host keeps its helpers in the retired
`host-only` cache copy, so the new build can replace `dist` while that
Host lives. Since rc.11 a running Host holds the helper inside `dist` open
on Windows, so the rc.11 to stable path is the documented one: exit the
running KodaX before updating. Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
manual maintainer steps; publishing moves npm `latest` from `0.7.96` to
`0.7.97`.

## v0.7.97-rc.11 Release Record

`v0.7.97-rc.11` makes Windows Host startup independent of `%LOCALAPPDATA%`
and names the cause of a native helper failure (Issues 476-479, ADR-104).
The Host runs its Windows native helpers in place from the install folder
and writes nothing to `%LOCALAPPDATA%` at startup; only the copy a sandbox
account runs stays in `%LOCALAPPDATA%\KodaXNativeArtifactsV3`, and old
`host-only` folders there are no longer used. A native helper failure
carries one of four non-retryable codes instead of a generic "unavailable"
message that lists every folder searched: `native_artifact_missing`,
`native_artifact_removed_after_provision`,
`native_artifact_provision_access_denied` or
`native_artifact_cache_path_unsupported`; Host startup reports it as the
`daemon_startup_failed` reason and sandbox setup as its `code`. A Windows
profile moved to another disk with a junction works.
`kodax-windows-sandbox.exe` carries KodaX version information and an
`asInvoker` manifest, and `npm run build:native` fails without them. The
CI/Release in-place upgrade gate now pins the published rc.10 tarball.
Every v0.7.96 stable and v0.7.97-alpha.1 through rc.10 client contract is
retained; the `daemon_startup_failed` reason and the sandbox setup `code`
can now carry the four codes. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
manual maintainer steps.

## v0.7.97-rc.10 Release Record

`v0.7.97-rc.10` narrows the Full Access ask to the deletion of an important
folder (ADR-092) and lets Full Access write `extensions/` and
`integrations/` directly (ADR-091, amended). Full Access asks before
recursive deletion of the filesystem or a drive root, a top-level folder of a
drive or of the home directory, the home directory, or the project root or an
ancestor, and before a glob such as `rm *` that selects everything in one of
them; `mkfs`, `dd` to a device, fork bombs and deeper deletions outside the
project no longer ask, and routine cleanup still runs without a prompt.
Edits and Auto still ask the user for these state writes, one call at a time.
`minimax-coding` adds `MiniMax-M4` (1M context, always-on thinking, a
262,144-token output ceiling, image input) and drops `MiniMax-M3`,
`MiniMax-M2.7` and `MiniMax-M2.7-highspeed`, which M Plan no longer lists.
An app that excludes `spawn_agent` is no longer told that delegation is
unavailable, so it uses its own delegation tools (Issue 458). A short
provider API key no longer splits a streamed reply into one message per
token. After the user approves a change outside the workspace, an approved
`undo` of it runs (Issue 463). The Auto reviewer model set in
`config.json` takes effect, and `KODAX_AUTO_MODE_CLASSIFIER_MODEL` counts
only in the Host's own environment (Issue 469). `/model provider/` lists
models in catalog order with the provider default first, and a client that
asked to exit can no longer register a Host Tool lease. The CI/Release
in-place upgrade gate now pins the published rc.7 tarball. Every v0.7.96
stable and v0.7.97-alpha.1 through rc.7 client contract is retained; under
Full Access the Runtime and the direct SDK entry no longer route writes to
`extensions/` and `integrations/` to the user. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
manual maintainer steps.

## v0.7.97-rc.7 Release Record

`v0.7.97-rc.7` is the seventh release candidate of the v0.7.97 line:
permission tiers for KodaX state writes and the Full Access ask before
commands nobody can undo (ADR-091, ADR-092). Text tool writes to Memory
and live Host state are refused in every mode. Writes to credentials,
`config.json`, Exec Policy, `extensions/`, `integrations/` and the project
`.kodax/` need the user: Edits and Auto ask one call at a time without
offering a grant, Auto skips its reviewer, Full Access writes them
directly except `extensions/` and `integrations/`, and Plan refuses. Full
Access asks before recursive deletion of the root, home, the project or
anything outside it, `mkfs`/`format`, `dd` to a device and fork bombs; the
answer covers one call, saved grants do not match, and routine cleanup
still runs without a prompt. The effective-permissions prompt tells the
model so; a three-model eval cut retry requests after a decline from 4/9
to 0/9. Edits and Plan permission decisions issue the one-call text write
receipt Auto already issued, and `~` and temp aliases resolve once for the
permission check and the file tools. A2A serving no longer decides whether
the Host starts (Issue 457, ADR-093): restart recovery writes the task file
once, startup waits at most 3 seconds for serving, a failure is shown with
its cause and fix and retried on a backoff, and an `a2a.json` change applies
without a restart. The Windows sandbox launch probe starts in the shell's
folder, so a per-user install no longer reports setup required (Issue 456),
and text tools write under a Windows TEMP that uses 8.3 short names. The
CI/Release in-place upgrade gate now pins the published rc.6 tarball. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.6 client contract is retained; the direct SDK
entry blocks these writes and commands when no `beforeToolExecute` hook is
set. The changes are listed in the [CHANGELOG](../CHANGELOG.md).
Cross-platform manual acceptance, installed Space/SDK acceptance, the
Space dependency bump and npm publication remain manual maintainer steps.

## v0.7.97-rc.6 Release Record

`v0.7.97-rc.6` is the sixth release candidate of the v0.7.97 line: the
work budget, image token estimates, oversized daemon frames and Script
call records (Issues 451-454, ADR-088, ADR-089, ADR-090). The AMA work
budget counts model turns of the Run and its sub-agents instead of tool
calls, Script leaf calls and Actor turns: 500 by default, asked at 450,
500 more per approval. Stop on the dialog ends the Run with its
transcript, and a Run without `askUser` extends the budget silently
instead of failing its sub-agents or Script cells. An image costs
`ceil(min(width × height, cap) / 750)` tokens for the size the Run sent;
GLM models declare a 6.1 MP cap, other models use 1.15 MP, custom
provider models may set `imagePixelCap`, and the compaction notice shows
the sizes before and after. A Runtime Run result leaves out
`runtimeSessionSnapshot`, which had copied every extension record of the
Session and pushed a `run.await` result past the 8 MiB frame limit. The
Host now measures each frame: an oversized response fails only its own
request with `response_too_large`, an oversized `session.view` becomes
`status: interrupted`, and another subscription notification becomes
`subscription.error`; before, the client dropped the connection and
reconnected in a loop. A Script call record keeps a size and hash in
place of a string that is a whole base64 data URL, while the tool still
receives the full image. The CI/Release in-place upgrade gate now pins
the published rc.5 tarball. Every v0.7.96 stable and v0.7.97-alpha.1
through rc.5 client contract is retained; Runtime Run results drop
`runtimeSessionSnapshot`, and the public `degradedContinue` field is
deprecated and never set. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication
remain manual maintainer steps.

## v0.7.97-rc.5 Release Record

`v0.7.97-rc.5` is the fifth release candidate of the v0.7.97 line:
request image limits and session recovery for a rejected history
(Issues 449, 450, ADR-087). A 520x9800 screenshot had exceeded the
provider's 8192 px limit, and every later request of the session failed
with the same 400. Requests now scale images over 8000 px on a side while
the file and the transcript keep the original. KodaX records which image
payloads each provider and model accepted; on a 400, 413 or 422 that is
not about the account, the images that model never accepted are retried
at 2000 px and then omitted with the provider's reason, even when the
error does not mention images. Accepted images keep their bytes and the
prompt cache, and these steps make no model call and use no retry slot.
The Anthropic-compatible client sets a request timeout, so the
non-streaming recovery request is no longer refused locally, and a 4xx
is classified by its status before its text. When the same content
rejection from the same provider and model ends two Runs of a session
that has an answered turn, the failure is marked `historyRejected`: the
REPL suggests `/recover` and the Host reports
`failureDetail.historyRejected`, also after a restart. Nothing changes
automatically, and a live request with the real screenshot has not been
run. ADR-086 makes the CLI bundle ceiling a regression tripwire of the
largest release CLI build plus 64 KiB, 5 MiB + 9 KiB (5,252,096 bytes),
replacing the 5 MiB − 49 KiB gate. The licence text is KAI-FCL 1.1, with
Wei Zhang (icetomoyo) as the copyright owner and licensor, and
`npm run release <flags>` is the same command as
`node scripts/release.mjs <flags>`, with unknown arguments refused. The
CI/Release in-place upgrade gate now pins the published rc.4 tarball.
Every v0.7.96 stable and v0.7.97-alpha.1 through rc.4 client contract is
retained; `failureDetail` gains the optional `historyRejected`. The
changes are listed in the [CHANGELOG](../CHANGELOG.md). Cross-platform
manual acceptance, installed Space/SDK acceptance, the Space dependency
bump and npm publication remain manual maintainer steps.

## v0.7.97-rc.4 Release Record

`v0.7.97-rc.4` is the fourth release candidate of the v0.7.97 line: the
Windows sandbox setup consent repair (Issue 448). `kodax-windows-sandbox.exe
__elevated-setup` asks for UAC consent once and starts an elevated session
that connects back to a named pipe served by the calling process; setup
sends `srt-win uninstall`, `srt-win install` and the account capability
step over that pipe, so replacing an old sandbox account shows one prompt
instead of three and the PowerShell `RunAs` script is gone. The session
trusts only the sandbox runner hash built into the native helper and
refuses a wrong hash before the prompt. The UAC wait has its own 10-minute
clock, each step has its own limit, and a prompt approved after the wait
gave up finds no pipe and runs nothing. `SandboxSetupOutcome.code` is one
of `setup_lock_busy`, `idle_probe_failed`, `sandbox_account_busy`,
`elevation_timeout`, `elevation_cancelled`, `elevated_step_failed`,
`native_artifact_unavailable` or `setup_failed`, `status: 'cancelled'`
means exactly `elevation_cancelled`, and `onProgress` reports
`waiting-for-other-setup`, `awaiting-elevation` and `elevated`. A second
caller waits up to 45 minutes for a running setup and reuses it, and an
interrupted setup is reported as `[windows_setup_interrupted]`. Real-UAC
acceptance on the customer machine remains pending. The Issue 448 change
put the CLI bundle 351 bytes past the audited 5 MiB minus 49 KiB gate; the
gate is unchanged, and the CLI entry now builds with the `utf8` charset so
its CJK UI text is no longer emitted as six-byte escapes. The CI/Release
in-place upgrade gate now pins the published rc.3 tarball. Every v0.7.96
stable and v0.7.97-alpha.1 through rc.3 client contract is retained;
`SandboxSetupOutcome` gains the optional `code`, and `/sandbox` exports
the `KodaXSandboxSetupErrorCode` and `KodaXSandboxSetupPhase` types. The
changes are listed in the [CHANGELOG](../CHANGELOG.md). Cross-platform
manual acceptance, the real-UAC acceptance run, installed Space/SDK
acceptance, the Space dependency bump and npm publication remain manual
maintainer steps.

## v0.7.97-rc.3 Release Record

`v0.7.97-rc.3` is the third release candidate of the v0.7.97 line: MCP
detail on demand (ADR-083), the PowerShell-free Windows sandbox helper
(Issue 443), one writer lane per independent fix (ADR-084), temporal
artifact evidence (FEATURE_320) and unique memory tool-outcome ids. MCP
keeps its resident manifest in the retained Managed Run Context and
discloses detail on demand: `mcp_search` rows carry an argument
signature, `mcp_describe` accepts up to 10 ids, a call rejected for its
arguments returns the tool's input schema, and each server line can carry
a cached one-line purpose from the initialize result. `mcp_call` follows
the target tool's annotations: Plan and Edits run a tool marked
`readOnlyHint` that is not destructive, Edits asks before any other MCP
tool, a Session grant binds the MCP tool id rather than its arguments, and
a failed read-only built-in names a same-named MCP tool in its error and
never runs it (CAP-025). Server configs accept `enabledTools` and
`disabledTools`, tool calls default to a 300-second timeout restarted by
server progress, a stop sends `notifications/cancelled`, discovery retries
HTTP 408/429/5xx twice, and the catalog cache carries a config
fingerprint. On Windows, KodaX no longer uses PowerShell to write its
sandbox helper into `%LOCALAPPDATA%`, which Windows Defender had
quarantined: the hash-verified helper writes and verifies its own
protected copy, a cold start launches no `powershell.exe`, the effect Job
supervisor, Job recovery and the sandbox SID probe run as native
subcommands with PowerShell only as a fallback, and a helper that security
software removes fails with `daemon_startup_failed`,
`reason: 'native_artifact_removed_after_provision'` and `retryable: false`
(Issue 443; quarantine on a customer machine is not yet re-verified). A
request listing several independent fixes now normally dispatches one
writer lane per fix once a quick look shows where each fix lives, and
fixes that may touch the same files stay in one lane (ADR-084).
`artifact_open` reports GIF, animated WebP and MP4/MOV/WebM timelines, and
temporal `artifact_capture` returns PNG samples at the requested seconds:
GIF and WebP decode in the prepared Chromium, video needs the Host's
absolute `ffmpegExecutable` and stays unverified without it, and coverage
is always `sampled` (FEATURE_320). Memory keeps tool outcome observation
ids unique when a provider reuses a tool call id. The CI/Release in-place
upgrade gate now pins the published rc.2 tarball. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.2 client contract is retained;
`ClientMcpServerConfig` gains the optional `enabledTools` and
`disabledTools`, and `CapabilityProvider.execute` gains an optional
options argument that carries `signal`. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance, installed
Space/SDK acceptance, the Space dependency bump and npm publication remain
manual maintainer steps.

## v0.7.97-rc.2 Release Record

`v0.7.97-rc.2` is the second release candidate of the v0.7.97 line:
RepoIntel phase 0, the reasoning-replay repairs and the `glm-5.4`
listing. RepoIntel keeps to what git can answer by default (FEATURE_317):
under the default `auto` mode agents get `repo_overview`, `changed_scope`
and `changed_diff` while the semantic tools (`module_context`,
`symbol_context`, `process_context`, `impact_estimate`,
`relationship_scan`, `cyclic_dependencies`, `semantic_lookup`), the
injected module/impact context and the background index build need
`repoIntelligenceMode` `full` or `light` or
`KODAX_REPO_INTELLIGENCE=full|light`; truncated lists report how many
items were left out, a name the index does not know is a not-found error,
an unresponsive index reports warming or unavailable with no placeholder
result and no fallback to the largest module; `changed_scope` pages its
file list and injected context no longer carries timestamps; and the
index is stored under `<config home>/repo-intelligence/` instead of
`.agent/repo-intelligence/` in the workspace. Switching models no longer
teaches the new model to write its thinking into the reply: readable
reasoning replays only through the target's reasoning channel (unsigned
thinking on lenient Anthropic-compatible endpoints, `reasoning_content`
on OpenAI-compatible ones) and is dropped elsewhere, signatures,
redacted thinking and encrypted reasoning still replay only to the
endpoint that produced them, and replay removes a leading
`<prior_reasoning>` segment from earlier replies so already-polluted
sessions recover (Issue 441). Gemini and pi-messages endpoints replay
tool calls from another model as real calls and results instead of
`<prior_tool_call>` text, using Google's documented skip signature on
Gemini and an `unknown` origin with zero usage on pi-messages (Issue 442;
pi-messages has not been tested live). `zhipu-coding` lists `glm-5.4`
with the `glm-5.3-flash` settings; a live check confirmed the model ID
exists but the upstream was overloaded (error 1305), so effort, tools,
limits and image input are unverified. The CI/Release in-place upgrade
gate now pins the published rc.1 tarball. Every v0.7.96 stable and
v0.7.97-alpha.1 through rc.1 client contract is retained. The changes
are listed in the [CHANGELOG](../CHANGELOG.md). Cross-platform manual
acceptance, installed Space/SDK acceptance, the Space dependency bump and
npm publication remain manual maintainer steps.

## v0.7.97-rc.1 Release Record

`v0.7.97-rc.1` is the first release candidate of the v0.7.97 line:
the model catalog refresh and the late provider/Host/REPL repairs
(Issues 431-440). The `anthropic` provider lists Claude Fable 5.2 (1M
context, 128K output, always-on adaptive thinking) and the `openai`
provider lists the GPT-6.x lineup with per-model effort declarations;
defaults move to `claude-sonnet-5-5` and `gpt-6.2-sol`, and the Codex
CLI bridge falls back to `gpt-6.2-sol` while dropping GPT-5.3 Codex
Spark. Native Claude models no longer fail a forced-tool or legacy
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
434). The memory review inbox scan checks `processing/` without a lock
and locks only a stale-claimed session (Issue 435; reclamation stays
with open Issue 437). The Host and the CLI stop blocking on repeated
Git and PowerShell probes: `tryGitRemote` remembers `git config --get
remote.origin.url` per directory and refreshes it asynchronously, and
the CLI and its providers use the installed native Windows process
helper, so a scripted first turn on a fresh Host replies in 3.9-4.2 s
instead of 5.1-5.7 s and an ordinary turn starts no synchronous
process (Issue 439). The memory review receipt fires
`onMemoryReviewReceipt` only after its job is durably completed
(Issue 440). The REPL no longer jumps while a reply streams under
"Thinking…" (Issue 438) and echoes a submitted input at once before
the Host view shows it. The CI/Release in-place upgrade gate now pins
the published beta.13 tarball. Every v0.7.96 stable and v0.7.97-alpha.1
through beta.13 client contract is retained. The changes are listed in
the [CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.13 Release Record

`v0.7.97-beta.13` is the thirteenth beta of the v0.7.97 line: the Space
integration repairs and Session-read cost fixes (Issues 424-430). A
client exit whose cleanup failed no longer blocks every later start
once the old Host has exited: recovery waits only for processes that
still run, returns the surviving gap (cleanup_failed, outcome_missing,
containment_unavailable, owner_identity_unverified,
owner_identity_mismatch) as the reason of a ready/start_or_connect
result, and only `host_shutdown_verified` proves the old exit; a
cleanup exception is recorded as `cleanup.state: 'unknown'` and the
requested Host stop still goes ahead (Issue 424). A managed Run started
with a prepared prompt and `context.rawUserInput` sends and saves the
user's exact words instead of the prepared prompt, and
`runManagedTask` no longer appends a second copy (Issue 426).
`runs.start` returns `warnings` for retired inputs (`mode: 'coding'`,
`agentMode: 'sa'`) on the Run handle (Issue 427), the daemon maps
Runtime failure codes to protocol codes with the original code in
`data.conflict`/`data.reason` instead of `internal_error` (Issue 428),
and `runtime.daemon.integrations()` reads integration health without
the preflight (`integrationConfigResilience.healthQuery`, Issue 429).
The daemon preflight reuses cached Session-list and Actor metadata
while their files are unchanged and retries busy Sessions, so its cost
no longer grows with every Session ever kept (Issue 430). Session
first-line reads start at 4KB, conversation pages read each inline
record once, a Session's malformed-record warning logs once per count
per process (Issue 425), and display-history checkpoints append a
bounded delta during a Run instead of rewriting the whole Session
every 500ms. FEATURE_312/313 register the SDK v2 contract decisions.
The CI/Release in-place upgrade gate now pins the published beta.12
tarball. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.12
client contract is retained. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.12 Release Record

`v0.7.97-beta.12` is the twelfth beta of the v0.7.97 line: one prompt
chain for every root Run and a final outcome for every Stop. Every root
Run — `runKodaX`, `startKodaX`, `KodaXClient`, the Runner preset and
`runs.start` without `mode` — now uses the managed Worker with the same
tool text as Space and the REPL (FEATURE_311), which also retires SA
mode (FEATURE_310), lets applications shape the managed prompt through
`context.prompt`, honors `maxIter` on root Runs and cuts first-request
input by about 28-34%. SDK capability `actorSettlementConvergence` is
now `3`: every Stop settles (Issues 412-414), a fenced Session heals in
the background without a Host restart, a Run asked to stop no longer
keeps the Host from stopping, and a failed Run reports its real cause
in `failure.detail` with credentials removed (ADR-078). Provider
requests carry `X-Session-Id`, new session ids are UUIDv7, Host
`create` and `fork` reject unsafe session ids, and A2A Tasks continue
one Runtime Session per principal context without reading or writing
the Host owner's memory (Issues 416-418, 423, ADR-077). Constructed
artifacts load only with a machine-local approval, and a directory
alias no longer exposes the trusted project Exec Policy (Issues 419,
422). The CI/Release in-place upgrade gate now pins the published
beta.11 tarball. Every v0.7.96 stable and v0.7.97-alpha.1 through
beta.11 client contract is retained. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.11 Release Record

`v0.7.97-beta.11` is the eleventh beta of the v0.7.97 line: readable
Session history during a busy Run and tool-neutral Skills. Older
Conversation cache pages, entry chunks and cursors stay readable and
valid while a Run writes: each cache keeps an append-only revision log
(format v11) with prefix-preserving full-save rebuilds, reads run
without the write boundary or the newest revision, checkpoint saves are
throttled to 500 ms, and a read blocked by another writer reports
`reason: 'writer_active'` instead of `source_changed`. `allowed-tools`
in a Skill or command no longer restricts tools, hooks or dynamic
context — every call follows the Host permission mode and sandbox — the
builtin Skills drop the field, and a packaged Electron app resolves
builtin Skills to the `app.asar.unpacked` copy. Session views retain a
failed Run's error item, and `ask_user_question` names skipped question
texts as `unanswered` in partial results. The CI/Release in-place
upgrade gate now pins the published beta.10 tarball. Every v0.7.96
stable and v0.7.97-alpha.1 through beta.10 client contract is retained.
The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.10 Release Record

`v0.7.97-beta.10` is the tenth beta of the v0.7.97 line:
merged-input acknowledgement in the Space client contract.
`ClientViewItem.inputIds` names every accepted input the Host merged
into one canonical user message, head (`inputId`) first, on live views,
restored sessions and read history alike, so a client retires each
merged input's pending bubble without per-input reads; the field is
absent on unmerged messages and legacy history. A Host restart between
saving a merged user message and marking its batch submitted no longer
restores the merged non-head inputs as `queued`; every pending-input
restore, validateRestore filter and interrupt filter treats `inputIds`
as consumed, matching the merge acknowledgement path. The CI/Release
in-place upgrade gate now pins the published beta.9 tarball. Every
v0.7.96 stable and v0.7.97-alpha.1 through beta.9 client contract is
retained. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.9 Release Record

`v0.7.97-beta.9` is the ninth beta of the v0.7.97 line: data root
relocation for Space (FEATURE_306), steer withdrawal, and two Host
fixes from Space integration. `resolveKodaXHome` resolves the data root
without touching `process.env` and ignores a relative `KODAX_HOME` with
a warning. `copyKodaXDataRoot` copies a data root into an empty target
under an incomplete marker, skips per-Host state, refuses a running
Host and rebases absolute paths into the old root in `.json` / `.jsonl`
files; a failed copy removes only what it created. `inputs.withdraw`
takes back a `steer` input until its Run claims it, and a `steer` whose
Run ends without delivering it reads `dropped`. A principal-scoped
client exit stop is refused with `connected_clients` before draining
while a peer is attached (Issue 410), and a failed Windows daemon
launch names the cause its own attempt logged (Issue 409 follow-up).
The CI/Release in-place upgrade gate now pins the published beta.8
tarball. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.8
client contract is retained. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.8 Release Record

`v0.7.97-beta.8` is the eighth beta of the v0.7.97 line: the Windows
daemon startup reliability repairs from the customer incident report
(Issue 409). The fail-closed startup path no longer compiles C# through
PowerShell: Job membership, kill-on-close and both process-creation
identities are verified by the bundled, hash-verified native
`__daemon-job-identity`, and the startup Job owner is the native
`__daemon-job-supervise` helper, which starts the daemon suspended,
assigns it to the kill-on-close Job before resume and publishes
readiness atomically, refusing a pre-existing Job of the same name. A
failed startup retains its exact cleanup handles while admissions for
the same home/slot serialize until cleanup settles; `child_exit` is
retryable, a competing startup owner must be alive to matter, and the
child that exits carries its last `bootstrap.log` `[Error]` line. The
CI/Release in-place upgrade gate now pins the published beta.7 tarball.
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.7 client contract
is retained; no SDK surface changes. The changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance,
installed Space/SDK acceptance, the Space dependency bump and npm
publication remain manual maintainer steps.

## v0.7.97-beta.7 Release Record

`v0.7.97-beta.7` is the seventh beta of the v0.7.97 line: the Space SDK
image projection, attachment and approval-attribution repairs triaged from
the Space integration report (Issue 408). Model-facing observation labels on
accepted user images leave the current view, canonical history and search,
which return the user's original text; image observations surface as
optional `attachments[].observationId/width/height/sha256`, and saved
beta.5/beta.6 inputs are projected without rewriting their canonical model
context. The Host attachment reader accepts PNG, JPEG, WebP and GIF with
actual byte validation, returns the actual `mediaType`, resolves history
attachment IDs as well as live view IDs, and keeps the 512 KiB/10 MiB
bounds and expected-hash checks. `visual_history`, `visual_inspect` and
`visual_read_pixels` resolve to the `read` capability beside an explicit
built-in inventory with a completeness test, and extension `tool:before`
approvals carry structured `options.extensionAsks` attribution that
survives aggregation, child forwarding, the Host registry and both client
adapters. The CI/Release in-place upgrade gate now pins the published
beta.6 tarball. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.6
client contract is retained; migration steps are in
[SDK_MIGRATION.md](SDK_MIGRATION.md#sdk-integration-corrections-shipped-in-v0797-beta7)
and the changes are listed in the [CHANGELOG](../CHANGELOG.md).
Cross-platform manual acceptance, installed Space/SDK acceptance, the Space
dependency bump and npm publication remain manual maintainer steps.

## v0.7.97-beta.6 Release Record

`v0.7.97-beta.6` is the sixth beta of the v0.7.97 line: one Host per
`KODAX_HOME` (ADR-075, FEATURE_305, originally targeted at `v0.7.98`). The
breaking change removes the Host-location `profile` from the SDK entry
points and the `kodax daemon`/`a2a serve` commands; passing it fails with
`runtime_host_migration_required`, and isolation moves to a separate
`homeDir`, `--home` or `KODAX_HOME`. A legacy-slot Host that an older Space
started is still found through the storage-owner redirect, and its
profile-split Session settings, order, queued inputs and Session-scoped
permission grants merge once into the one Host's state; global grants
approved in such a Host are dropped (Issue 407). Space and the CLI share one
compatible Host across installations and versions (Issue 405), and a CLI
started beside Space's Host attaches to it and keeps provider credentials
(Issue 406). The standalone binary's Linux native text authority loads on
glibc 2.17 and on kernels before 5.8 (Issues 403–404), a failed native text
addon load no longer crashes the next tracked write (Issue 402), and Session
settings no longer drift with shared user defaults. The CI/Release in-place
upgrade gate now pins the published beta.5 tarball. Acceptance is recorded in
the [FEATURE_305 test guide](test-guides/FEATURE_305_v0.7.97_TEST_GUIDE.md).
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.5 client contract is
retained except the removed `profile` option; migration steps are in
[SDK_MIGRATION.md](SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed)
and the behavior changes are listed in the [CHANGELOG](../CHANGELOG.md).
Cross-platform manual acceptance, installed Space/SDK acceptance, the Space
dependency bump and npm publication remain manual maintainer steps.

## v0.7.97-beta.5 Release Record

`v0.7.97-beta.5` is the fifth beta of the v0.7.97 line: the `KodaX-next-dev`
integration plus post-beta.4 repairs. It ships the SDK foundation hardening
(Issues 378–385: extension `tool:before` on every dispatch path and failing
closed, agent-home `extensions/` and `integrations/` protected from model
writes, `web_fetch` metadata and public-to-private redirect refusal, user
Skills and personal workflows from the agent home), FEATURE_303 proxy and
private CA support and FEATURE_304 extension asks, both originally targeted
at `v0.7.98`. It also ships durable visual observations (`visual_history`,
`visual_inspect`, `visual_read_pixels`) whose whole-task value remains
unproven, Managed Run Context reuse across Runs, scoped tool contracts and
the root goal budget for child usage (Issue 377). Post-integration repairs
cover Windows sandboxing after profile-file replacement (Issue 399),
extinct Run child records at cold Host start (Issue 398), idle agent-home
retention with `daemon.log` rotation (Issue 400), PowerShell module cache
reuse in extension `exec` (Issue 386), on-demand optional CLI components
within the unchanged 49 KiB headroom, and Host-owned PNG evidence reads.
The CI/Release in-place upgrade gate now pins the published beta.4 tarball.
Integration evidence is archived in Git history (`docs/designs/next-dev-integration-execution-2026-11-09.md`).
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.4 client contract is
retained; the security-driven behavior changes are listed in the
[CHANGELOG](../CHANGELOG.md). Cross-platform manual acceptance, installed
Space/SDK acceptance and npm publication remain manual maintainer steps.

## v0.7.97-beta.4 Release Record

`v0.7.97-beta.4` is the fourth beta of the v0.7.97 line: Space SDK
instruction and history client contract repairs. AGENTS-only editor loading
returns beside a tagged instruction loader whose ordered sources carry
`kind:'agents'|'rule'` with typed skip diagnostics. History contract v2
validates revision-fenced complete turn targets for Fork, Rewind and Retry
under the storage lock, replaces stale results with the shared
`resync_required` error contract, and adds ordinary bidirectional paging,
cancellable budgeted reads and bounded source reuse without extra Provider
requests. The SDK negotiates v2 on the wire while strict beta.3 clients keep
their original response shapes; typed SDK/Host capability checks and
optional Product launcher requirements add no mandatory basic-startup gates,
and model prompts are unchanged. The CLI embeds its native manifest map
compactly without unreachable copies, keeping the audited 49 KiB headroom
under the unchanged 5 MiB
limit, and the CI/Release in-place upgrade gate now pins the published
beta.3 tarball. Validation is recorded in the
[FEATURE_298 test guide](test-guides/FEATURE_298_v0.7.97_TEST_GUIDE.md).
Every v0.7.96 stable and v0.7.97-alpha.1 through beta.3 contract is
retained. Cross-platform manual acceptance, installed Space/SDK acceptance
and npm publication remain manual maintainer steps.

## v0.7.97-beta.3 Release Record

`v0.7.97-beta.3` is the third beta of the v0.7.97 line: a repair release for
long-context recovery, durable Actor settlement and saved Session history.
Context-capacity errors recover through bounded reads, adaptive compaction
budgets and strict complete-summary parsing that retain original tool
evidence and report capacity failure instead of stalling; a paged original
input replaced by capacity admission stays unread so the model reads it
again. Independent Actor Runs settle only from the exact Turn's durable
terminal state and reconcile both crash windows without replaying completed
execution; Session work mode locks after the first accepted root Run and
survives Actor settlement, checkpoint recovery and verified legacy
generation recovery. The `productHistoryLocation` and
`productHistoryTurnResolution` Host capabilities locate saved history around
search hits and resolve complete turns for Fork and rewind, and Markdown rule
fragments load from `~/.kodax/rules` and `.kodax/rules`. Interrupted Host
exits recover from verified Windows containment evidence, identical Host
builds are shared across installations and abandoned daemon publications are
removed in bounded idle rounds. DOCX visual review converts through a
host-supplied LibreOffice by default and discloses field recalculation.
Complete audited Windows programs ship as byte-verified resources in npm
packages and native archives, restoring the 49 KiB CLI reserve beneath the
unchanged 5 MiB limit. Bounded real-model probes use a 64K application budget
and do not validate native sub-100K models or arbitrary whole-document
reading quality. Every v0.7.96 stable and v0.7.97-alpha.1 through beta.2
contract is retained. Cross-platform manual acceptance, installed Space/SDK
acceptance and npm publication remain manual maintainer steps.

## v0.7.97-beta.2 Release Record

`v0.7.97-beta.2` is the second beta of the v0.7.97 line: Script execution
reliability hardening — VM call paths expose complete collision-safe tool
aliases beside original names, typed program data carries normalized read
windows and trusted structured JSON, and duplicate model output is projected
only when the original receipt stays fully readable; native tool names are
encoded at the Anthropic-compatible wire boundary and restore canonical
identity, arguments, permissions and deltas; an isolated optional
sourceContent view preserves original content beside display output, and
Host tools may declare outputSchema served on demand through `mcp_describe`
without enlarging default menus; missing Node globals gain bounded
contextual guidance without displacing original QuickJS error JSON or
settled receipts. Shared Host recovery refreshes promoted observers,
preserves owner-bound pending input recovery with idempotent withdrawal
receipts, reclaims proven dead history locks and enforces trusted Agent
mode before execution; Host-owned repo diagnostics/prewarm and durable
Workflow finalization with physical task draining and protected project
references land. Bounded real-model validation records Script model-facing
reliability as recommend-iterate without efficiency or general
intelligence claims. Every v0.7.96 stable and v0.7.97-alpha.1 through
beta.1 contract is retained. Cross-platform manual acceptance and npm
publication remain manual maintainer steps.

## v0.7.97-beta.1 Release Record

`v0.7.97-beta.1` is the first beta of the v0.7.97 line: Space-facing Host
execution and Session seams complete — Main-owned capability-gated default
Skills and consumption-time execution bindings select committed
expert/connector state with fresh credential/tool leases at actual Product
input consumption; Quick Ask promotes Sessions through Host-owned revision
checks with durable request-ID reconciliation while preserving the original
Session and history; plain redirect Run boundaries persist apart from legacy
explicit Skill queues and survive cold recovery with strict missing-method
rejection; Main bindings resolve before steer authority and retain the active
Run's principal and lease boundaries. Every core configuration update
publishes atomically under the shared lock with old bytes retained on failed
writes, damaged provider collections rejected before mutation, secret-free
errors and bounded Windows reader-denied replacement. The complete daemon
schema ships as packaged data inside the npm inventory while the CLI keeps
its size budget; owner-local temporary Run results stay awaitable after Host
Session cleanup. Windows protected paths retain lexical and physical
short-name fences with credential staging DACLs replaced without broad
grants, and bare `resume` discovery paints immediate `Finding sessions`
feedback without extra startup work. Every v0.7.96 stable and v0.7.97-alpha.1
through alpha.12 contract is retained. Cross-platform manual acceptance and
npm publication remain manual maintainer steps.

## v0.7.97-alpha.12 Release Record

`v0.7.97-alpha.12` is the twelfth alpha of the v0.7.97 line: public product
execution converges on the independent shared Host — embedded/default Runtime
construction, inline owner switching and function-based in-process
external-agent Hosts are retired behind an explicit daemon launcher with
one-way abandoned-owner policy migration, and
`runtimeExitSettlement`/`settleKodaXRuntimeExit()` retire. FEATURE_302
provider/OAuth credential parity lands the native Responses transport,
ordered history, native cloud protocols with scoped authentication, Mistral
Pi, native media classification, shared file credentials bound to actual
provider connections and hidden API-key setup; Claude 5.5 history fragments
and per-message effort controls join the LLM layer; manual data moves out
of the CLI JavaScript budget; and the 2026-11-01 full-chain audit's Windows
recovery, credential and permission hardening ships with lock diagnostics
and a Windows streaming-history PTY CI gate. Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.11 contract is retained. Cross-platform
manual acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.11 Release Record

`v0.7.97-alpha.11` is the eleventh alpha of the v0.7.97 line: explicit
Agent, Coding and experimental Script work modes land through the CLI,
`/work-mode` and managed SDK/Session paths with Coding as the default;
Ark, MiMo and MiniMax catalogs refresh their reasoning/capacity metadata;
non-interactive question outcomes are preserved with Host-owned deadlines;
Skill `Bash(pattern)` rules admit a single parsed command; MCP tool
originals stay readable through `part: 'original'`; structured task reports
project into Product views and recovered history; streaming progress shows
consistent estimated tokens; Windows stale-process recovery and
history-browsing cursor resync are corrected and sandbox filesystem
capabilities are validated at startup. Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.10 contract is retained. Cross-platform
manual acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.10 Release Record

`v0.7.97-alpha.10` is the tenth alpha of the v0.7.97 line: checkpointed
Runs and task trees resume after Host restart with fresh scoped authority
(Issue 322 follow-up), live context-capacity recovery reaches durable
generation boundaries, Kimi K3.1 provider routes join the registry with
all seven effort levels, and AskUser interactions gain answer-aware
policies while permission prompts keep their five-minute default. Every
v0.7.96 stable and v0.7.97-alpha.1 through alpha.9 contract is retained.
Cross-platform manual acceptance and npm publication remain manual
maintainer steps.

## v0.7.97-alpha.9 Release Record

`v0.7.97-alpha.9` is the ninth alpha of the v0.7.97 line: shared Host Run
inspection checks Session admission through canonical identity metadata
instead of loading complete historical transcripts. A readable metadata
header with an unreadable body (for example a Windows ERROR_CRC surfacing
as EIO) no longer blocks unrelated Run listing, daemon inspection, or
idle-exit inspection; unreadable metadata still fails closed, active or
unknown Runs and Actor turns still block exit, and explicitly opening the
affected Session still reports its read error. Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.8 contract is retained. Cross-platform
manual acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.8 Release Record

`v0.7.97-alpha.8` is the eighth alpha of the v0.7.97 line: the Artifact SDK
ships inside the single main package. `@kodax-ai/kodax` gains
`/artifacts`, `/artifacts/client`, `/artifacts/runtime` and
`/artifacts/kodax` subpath exports; the workspace module turns private,
its pinned dependencies declare in the root package, and the declared Node
floor advances to 20.16. The main tarball stages the existing
module/worker/resource layout under `dist/artifacts/`, the tarball audit
validates every export/entry/dependency, the Release workflow runs an
installed-package Artifact gate, and `release.mjs` rejects a separate
`--artifacts` publication. Core startup stays free of renderer loading and
probes. Every v0.7.96 stable and v0.7.97-alpha.1 through alpha.7 contract
is retained. Cross-platform manual acceptance and npm publication remain
manual maintainer steps.

## v0.7.97-alpha.7 Release Record

`v0.7.97-alpha.7` is the seventh alpha of the v0.7.97 line: shared-Session
Host ownership resolves across daemon profiles (Space #222) — the launcher
finds the daemon that owns the canonical Session directory before startup,
waits for a starting owner's verified descriptor within the original startup
deadline and cancellation signal, and rechecks ownership if a peer wins
during bootstrap. Compatible Hosts are reused without restarting work; only
a guarded same-build orphan-exit policy refresh is permitted, retaining
active-work preflight, exact owner identity, and process-exit verification.
Structured owner/profile and upgrade-blocker diagnostics publish, and daemon
startup and connection timeouts surface as retryable `daemon_startup_failed`
and `ETIMEDOUT` failures. Concurrent CLI starts recognize a starting daemon as the existing
owner; idle interactive Hosts retire after the accepted 30-second lifetime
while explicit daemon/A2A service owners are retained; Windows SDK
attachment reads targeted exact process identities within the original
startup controls; queued Runs drain instead of stranding; and restored
Sessions keep visible history across the display-window limit. The continuous `test:bundle` gate now includes
bundled real-process shared-Host recovery. Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.6 contract is retained. Cross-platform manual
acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.6 Release Record

`v0.7.97-alpha.6` is the sixth alpha of the v0.7.97 line: shared-Host startup
runs historical child recovery once under the Host and storage owner fences,
batches Windows identity queries, and projects canonical Actor metadata for
admitted active Sessions during preflight without loading transcripts;
`kodax -r`, Host, and SDK Session lists order by genuine recent message
activity with an optional `lastMessageAt`. New REPL Sessions stay Host-local
drafts until the first accepted user input is saved (Issue 368, CLI requires
`sessionDrafts:1`), restored views preserve user image attachments, and
concurrent resume launchers recover from transient inspection conflicts while
refreshing an older Host (Issue 369) without replaying shutdown or business
requests. Artifact bundle acceptance now requires prepared Chromium and never
counts a missing runtime as a visual pass. Every v0.7.96 stable and
v0.7.97-alpha.1 through alpha.5 contract is retained. Cross-platform manual
acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.5 Release Record

`v0.7.97-alpha.5` is the fifth alpha of the v0.7.97 line: FEATURE_301's
unified Artifact SDK and format backends ship — the accepted single
`ArtifactExecutionPort` seam grows to nine public operations with native
PDF, exact PNG/JPEG/WebP/SVG, candidate DOCX pagination, and local
HTML/SMIL evidence, over one execution port serving independent Node and
shared-Host clients; rendering works headlessly and core startup stays
free of renderer loading/probes. Busy daemon preflights are bounded before
redundant full state scans (Issue 367): a mutation beginning during a read
stops further scans and reports the actual method/count through the
existing shutdown fence, and busy work is never treated as safe to stop.
Every v0.7.96 stable and v0.7.97-alpha.1/alpha.2/alpha.3/alpha.4 contract
is retained. Cross-platform manual acceptance and npm publication remain
manual maintainer steps.

## v0.7.97-alpha.4 Release Record

`v0.7.97-alpha.4` is the fourth alpha of the v0.7.97 line: FEATURE_301
ships the independent `@kodax-ai/artifacts` package — PPTX authoring,
bounded editing, and current-file visual evidence through lightweight
rendering (optional LibreOffice/PDF conversion) — with an optional managed KodaX adapter built on managed
permissions, sandbox, and cancellation. The managed PPT review loop
validates native Office and autonomous non-Office decks against rendered
pages within bounded edit cycles. Main-agent result verification replaces
the out-of-band Sidecar Verifier: the built-in `visual-review` skill
covers static images/charts, paginated documents/slides/sheets,
interactive web/app/terminal/canvas/3D surfaces, and temporal
video/animation results; a read-only child reviewer may contribute within
the same Run; and unverified scope is reported honestly. Verifier
execution, config, live callbacks, `/verifier-log`, and
`KODAX_VERIFIER_*` diagnostics retire while persisted history readers
remain. Every v0.7.96 stable and v0.7.97-alpha.1/alpha.2/alpha.3 contract
is retained. Cross-platform manual acceptance and npm publication remain
manual maintainer steps.

## v0.7.97-alpha.3 Release Record

`v0.7.97-alpha.3` is the third alpha of the v0.7.97 line: trusted Main can
bound Product Workflows. `authorizeExecution` may return a
`workflowHostPolicy` — a `maxAgents` lifetime cap enforced with race-safe
spawn-slot reservations and a `tokenBudget` output budget — without
registering credential or hostTools leases; the Host capability moves to
`productExecutionAuthorization:2` and older Hosts reject it like a missing
capability. Policy-only authorizations bind to `/client` inputs, queued
consumes, and Skill/command/review derived Runs, never to independent
Actor admissions; steer cannot replace an active Run's policy, and
different policies never merge into one Run. Product Runs capture the
Host `workflow.maxConcurrency` at start, use the Host-owned workflow-runs
directory, and publish output usage only when every executed round
(including verification repair) reported it. Every v0.7.96 stable and
v0.7.97-alpha.1/alpha.2 contract is retained. Cross-platform manual
acceptance and npm publication remain manual maintainer steps.

## v0.7.97-alpha.2 Release Record

`v0.7.97-alpha.2` is the second alpha of the v0.7.97 line: it completes the
FEATURE_298 product seams embedders need to run the client inside a
trusted shell (Space). `connectKodaXClient` / `ensureKodaXClient` accept a
trusted `authorizeExecution` callback executed only in the product Main
process, gated by the Host capability `productExecutionAuthorization:1`;
authorizations register scoped credential and hostTools leases and attach
non-secret bindings per operation kind (queued consumes bind at
consumption, steers keep the target Run's authorization, redirects carry
their own; authorizations never merge). Every Provider wire request
carries its execution attribution. `lifecycle.requestExit` settles client
work and records durable exit receipts verified by `readKodaXClientExits`;
the Host exposes execution facts and per-session statistics, and a bundled
product-exit smoke pins the flow. Every v0.7.96 stable and v0.7.97-alpha.1
contract is retained. Cross-platform manual acceptance and npm publication
remain manual maintainer steps.

## v0.7.97-alpha.1 Release Record

`v0.7.97-alpha.1` is the first alpha of the v0.7.97 line: FEATURE_298's
unified product Host and client contract. The REPL pins to the independent
Host; the shared product session contract and SDK entry
(`KodaXProductClient` through `/client`) carry sessions, lineage, goals,
notices, paged history, queued inputs with batching and withdrawal, and the
steer/redirect/stop delivery distinction. Sessions derive by fork or
deterministic recovery seed; one permission authority installs in the Host;
skills, workflows, memory, MCP persistence, and A2A serving become
Host-owned; and runtime read/write gaps close (Issues 344-349). Every
v0.7.96 stable contract is retained. Cross-platform manual acceptance
remains open; npm publication remains a manual maintainer step.

Release validation against the tagged pre-release surfaced and closed two
Linux product defects before publication: frontmatter hooks never executed
where `/bin/sh` is dash (Issue 354), and a SIGKILLed daemon's zombie pid
wedge crash recovery (Issue 355). The interactive CI fixtures were
corrected to opt into interactive rendering and to classify episode
learning-review requests (Issues 356-357, test-environment causes), and the
machine-relative long-line layout budget moved to 90s on CI evidence while
root-cause profiling stays open (Issue 358).

## v0.7.96 Release Record

`v0.7.96` is the stable release of the v0.7.96 line. It finalizes the
fourteen release candidates: trusted text transactions and platform shell
containment across Windows, Linux, and macOS; daemon lifecycle arbitration;
nonblocking uncertain Shell cleanup with honest `effectOutcome: unknown`
settlement; turn-matched interrupted-Run recovery across Runs; provable
tool-history pairing and compaction-copy tracing; macOS system Git
preflight; provider authentication isolation; single-writer Runtime
transcript ownership; and Windows NUL-ACE startup recovery. CI runs inside
the tag-triggered Release workflow. Every rc.14 contract is retained; open
items remain tracked in `docs/KNOWN_ISSUES.md`. npm publication remains a
manual maintainer step.

## v0.7.96-rc.14 Release Record

`v0.7.96-rc.14` was the fourteenth release candidate of the v0.7.96 line.
Interrupted Run recovery reaches coding Runs and managed execution with
budgeted, turn-matched records; tool-history pairing survives internal
context splits; compaction copies trace to a provable root and truncate
with `partial` instead of flattening unproven regions; Anthropic-compatible
providers ignore an inherited `ANTHROPIC_AUTH_TOKEN`; the Ink host defers to
the Runtime as the single transcript writer; and Windows interactive
startup re-verifies the NUL account ACE behind a current setup marker after
a reboot (Issue 341). CI now runs as part of the tag-triggered Release
workflow instead of every push. Every rc.13 contract is retained. npm
publication remains a manual maintainer step.

## v0.7.96-rc.13 Release Record

`v0.7.96-rc.13` was the thirteenth release candidate of the v0.7.96 line.
Runtime-owned managed runs persist generated assistant messages and tool
results at Runner commit boundaries, before tools or subsequent provider
calls can hang: the current compacted transcript and queued-input
identities survive an interrupted run instead of being lost with a hung
request, host-owned persistence timing is unchanged, and initial input
replay is skipped rather than re-saving all history. Every rc.12 contract
is retained. npm publication remains a manual maintainer step.

## v0.7.96-rc.12 Release Record

`v0.7.96-rc.12` was the twelfth release candidate of the v0.7.96 line.
Uncertain Shell cleanup no longer blocks conversations: exhausted cleanup
retries return diagnostics and partial output to the model, unresolved
process identities become deferred cleanup records, successors and close
proceed, and an exhausted terminal Run settles honestly with
`effectOutcome: unknown` instead of claiming verified termination. Root
Runner iteration progress is exposed in Runtime live snapshots and durable
Actor turns, and exhausted native Actor children settle as failed with
`iteration_limit` while preserving partial results. The test toolchain
upgrades to Vitest 4.1.11 with fflate 0.8.3 (ZIP64 scan fix). Every rc.11
contract is retained. npm publication remains a manual maintainer step.

## v0.7.96-rc.11 Release Record

`v0.7.96-rc.11` was the eleventh release candidate of the v0.7.96 line.
SDK-owned background Git calls preflight the macOS system Git shim: a shared
DEVELOPER_DIR-aware platform guard detects the known developer-tools-missing
condition (exit code 2 only, TTL-cached, concurrent probes shared, and
recoverable after installation) so repo-intelligence, worktree, changed-diff,
checkpoint, agent-adapter, worktree-sweep, session-snapshot, REPL helpers,
and synchronous memory paths no longer repeat Apple's developer-tools
installation prompt. Ordinary Git on PATH, independent Git, and arbitrary
Bash/PTY commands are unchanged. FEATURE_300 is added as planned design-only
work for v0.7.99 (Issue 339). Every rc.10 contract is retained. npm
publication remains a manual maintainer step.

## v0.7.96-rc.10 Release Record

`v0.7.96-rc.10` was the tenth release candidate of the v0.7.96 line. Runtime
shutdown owns and drains the background work it starts: managed terminal
maintenance and memory setup/finalization IO plus background review drains
are registered with the owning Runtime, close refuses new work and awaits
already-started work before releasing resources, and managed execution
finishes its durable memory finalization before publishing completion.
Edits-mode `edit`/`write` no longer reject ordinary project files when a
workspace root contains protected native state: trusted text transaction
cache protection targets only the authorized canonical file while
development artifact trust still checks every authorized write root. The MCP
image-validation cancellation fixture is stabilized against legal
initialization delays. Every rc.9 contract is retained. npm publication
remains a manual maintainer step.

## v0.7.96-rc.9 Release Record

`v0.7.96-rc.9` was the ninth release candidate of the v0.7.96 line. A
one-shot startup handoff arbitrates Windows daemon publication against
launcher loss: unpublished daemon startup trees and their Job descendants
are reclaimed while published shared services and other clients' execution
stay untouched (Issue 337). Daemon state replacement retries only contended
Windows EPERM while atomically publishing the same flushed state under a
bounded monotonic failure budget; permanent errors and staging cleanup are
preserved and ownership ordering is unchanged, so concurrent JSON readers no
longer break replacement (Issue 338). Windows Runtime identity probes emit
structured lifecycle diagnostics through `setKodaXDiagnosticSink` with
bounded evidence and no commands, environment, output, or identity values.
Every rc.8 contract is retained. npm publication remains a manual maintainer
step.

## v0.7.96-rc.8 Release Record

`v0.7.96-rc.8` was the eighth release candidate of the v0.7.96 line. Custom
OpenAI-compatible reasoning is negotiated from `auto`: rejected efforts lower
through explicit levels without losing disable intent, hard-rejection caches
span streaming and non-streaming turns, and requested/sent effort plus
fallback reasons reach SDK hosts while `reasoning` and `reasoning_details`
replay only to the same endpoint and model. Timeout and cancellation errors
keep native DOMException semantics, nested causes, and redacted stacks across
scoped credentials. KodaX's default `NODE_ENV` no longer reaches user shell
commands, so `npm install` and `npm ci` keep devDependencies. Every rc.7
contract is retained. npm publication remains a manual maintainer step.

## v0.7.96-rc.7 Release Record

`v0.7.96-rc.7` was the seventh release candidate of the v0.7.96 line.
Successful writes return eligible file outputs over A2A in both coding and
managed execution, independently of conversation compaction and the memory
artifact ledger, with existing publication limits and legacy executors
preserved; HTML/HTM outputs are recognized as `text/html`. Every rc.6
contract is retained. npm publication remains a manual maintainer step.

## v0.7.96-rc.6 Release Record

`v0.7.96-rc.6` was the sixth release candidate of the v0.7.96 line. It
reduces Windows exit delays from unresolved historical Shell records:
process-tree queries are skipped only when every retained target is
definitively absent, unknown cleanup outcomes and Run recovery evidence are
preserved, and the Windows termination process is reused for its first
post-termination snapshot with exact identity checks, fresh verification,
and retries when cleanup is uncertain. Every rc.5 contract is retained. npm
publication remains a manual maintainer step.

## v0.7.96-rc.5 Release Record

`v0.7.96-rc.5` was the fifth release candidate of the v0.7.96 line and fixes
Issue 335. Read and MCP image bytes are validated at receipt and historical
images are prepared at run admission, reused across Anthropic/OpenAI
requests, retries, and compaction without repeatedly reading files. Confirmed
corrupt images become actionable text while valid bytes, text, tool status,
and original history are preserved; revalidation happens on new reads and
resume, stale MIME is corrected, and nested upstream error codes survive.
`validateImageBytes` ships through the LLM and media SDK, and the WASM codec
is included in Bun binaries and release archives. Residual native
request-content errors are diagnosed with the current Agent using one
evidence-backed text-only request plus one retry, without retaining
credentials or image snapshots. Every rc.4 contract is retained. npm
publication remains a manual maintainer step.

## v0.7.96-rc.4 Release Record

`v0.7.96-rc.4` was the fourth release candidate of the v0.7.96 line and fixes
Issue 334. New Session event journals initialize at sequence zero under the
existing lock instead of scanning unrelated Run logs, removing a synchronous
startup stall that could push concurrent Session history reads past their
15-second timeout. Cached sequence floors are bound to their journal epoch;
a missing or corrupt sequence file recovers the durable log maximum even when
another live Runtime holds an older cached floor, preventing duplicate event
sequences and lost replay progress, while valid cursors keep the constant-cost
path. Startup prewarm serves both Full RepoIntel routing and preturn from the
same complete result. Every rc.3 contract is retained. npm publication remains
a manual maintainer step.

## v0.7.96-rc.3 Release Record

`v0.7.96-rc.3` was the third release candidate of the v0.7.96 line. The
owning Runtime's `sessionCancellation` and `toolInvocation` capabilities are
projected through the default daemon handshake and capability query. An
accepted Shell Stop stays unconfirmed while process-tree cleanup is unknown:
cleanup retries target the original Run, exact recovery references survive
owner restarts, known descendants are preserved when refreshing process
identities, and Run cleanup evidence survives generic process sweeps; the
owning Run's Shell cleanup registration propagates through read/write child
executors. Shell results keep their cancelled/timeout status and captured
output with the unconfirmed-cleanup note appended. Every rc.2 contract is
retained. npm publication remains a manual maintainer step.

## v0.7.96-rc.2 Release Record

`v0.7.96-rc.2` was the second release candidate of the v0.7.96 line. A first
`sessions.cancel` request whose `expectedRunId` is already terminal is
rejected atomically inside the Runtime before a new Stop frontier is
published — typed `code: 'conflict'`, `denialSource: 'stale_run'`,
`retryable: false` — so a delayed request cannot stop successor Runs;
client-side status checks are unnecessary. Already accepted requests remain
replayable after their Run ends, including after Runtime restart, and a stale
request's target is never replaced by a later Run unless the user requests a
new Stop. Every rc.1 contract is retained. npm publication remains a manual
maintainer step.

## v0.7.96-rc.1 Release Record

`v0.7.96-rc.1` was the first release candidate of the v0.7.96 line. It
unifies trusted text authority across Runtime Sessions and direct SDK
entries: Full Access reaches native text transactions through `runKodaX`,
`runManagedTask`, and each `KodaXClient.send`; auto-approved concrete text
calls write their exact external target, including portable `tool_call`
dispatch, without granting a directory or reusing approval across operations
or Runs; explicit denials and native integrity checks remain enforced.
Direct and managed provider requests carry live host permission facts,
refreshed on retries, and runtime permission capability 6 fences older
daemon authority. Every beta.9 contract is retained. npm publication remains
a manual maintainer step.

## v0.7.96-beta.9 Release Record

`v0.7.96-beta.9` was the ninth beta pre-release of the v0.7.96 line and ships
FEATURE_299. Owned Run controls and atomic Session Stop work independently
of file locks across direct CLI, SDK, daemon, and ACP hosts under a single
acceptance-versus-confirmation Stop contract; duplicate and restarted Stop
requests converge, and owner/profile/scope failures are typed. Full Access
executes directly on the host without sandbox, approval prompts, or built-in
dangerous-command fallbacks while explicit forbidden rules stay enforced and
prompt rules are rejected under Never approval semantics;
`kodax execpolicy check --permission-mode full-access` inspects the profile without
running it. Managed extensions gain an execution contract with reload
isolation, runtime/session separation, and lock-independent effects. Legacy
oversized `actorSnapshot` metadata pages correctly instead of failing
Conversation continuation at a 64 KiB first-line boundary. npm publication
remains a manual maintainer step.

## v0.7.96-beta.8 Release Record

`v0.7.96-beta.8` was the eighth beta pre-release of the v0.7.96 line. It adds
`runtime.sessions.confirmIdentityAlias` for explicitly confirmed legacy
interrupt identities: registration verifies the original delivery receipt and
session revision, preserves an immutable audit record, and rejects competing
claims. The alias applies across conversation, page, and chunk reads, saves,
compaction, restart, and pagination; older caches rebuild; original messages
and journal events remain intact. Unconfirmed historical identities are not
inferred from text, timestamps, or turn IDs. All beta.7 contracts are
retained. npm publication remains a manual maintainer step.

## v0.7.96-beta.7 Release Record

`v0.7.96-beta.7` was the seventh beta pre-release of the v0.7.96 line, carrying every
numbered-beta contract. On top of beta.6 it adds multimodal result fidelity:
text/image tool results survive direct and managed dispatch, constructed
Worker RPC, allowing guardrails, capacity recovery, and MCP tool/resource
adapters, with MCP images persisted as attachments and image-capable OpenAI
providers receiving tool images after valid paired responses. Local
execution failures and Worker error codes carry typed classification through
child results, Actor metadata, and Runtime/daemon status. Delivered
interrupt entry references stay valid across context rewrites, storage
reads/saves, compaction, restart, and conversation pagination. npm
publication remains a manual maintainer step.

## v0.7.96-beta.6 Release Record

`v0.7.96-beta.6` was the sixth beta pre-release of the v0.7.96 line: a
review-hardening pass over the beta.5 diagnostics. The Anthropic diagnostic
repair mirrors the provider's pairing semantics — a retained orphan
`tool_use` is answered with the interrupted-tool marker inside its pairing
scope, real non-adjacent answers are hoisted, foreign and duplicate results
are dropped — the OpenAI diagnostic repair gains the same full pairing
scope, and assistant projection keeps source order, so the diagnostic hash
describes the messages actually sent. A 224-case wire contract suite proves
the projected envelope equals the real provider request across every
built-in and custom Anthropic/OpenAI provider. The native SDDL
auto-inherited normalization parses the flag field with its own regression
test. npm publication remains a manual maintainer step.

## v0.7.96-beta.5 Release Record

`v0.7.96-beta.5` was the fifth beta pre-release of the v0.7.96 line. The
built-in `deepseek` provider speaks DeepSeek's official
`api.deepseek.com/anthropic` wire with default model `deepseek-flash`
(DeepSeek-V4.1-Flash, 1M context, native image input) and the
`deepseek-v4-anthropic` reasoning preset; legacy `deepseek-v4-pro` remains
selectable. Replayed restored-session histories answer orphaned `tool_use`
calls with an explicit interrupted-tool marker, Anthropic serialization keeps
assistant block order, and typed `AbortError` cancellation takes precedence
over provider text matching. Windows sandbox setup advances to generation 11
(Issue 333): Codex-compatible profile/SSH ACL exclusions with setup-only,
ownership-exact generation-10 cleanup that retains old SID/nonce/roots across
retries. npm publication remains a manual maintainer step.

## v0.7.96-beta.4 Release Record

`v0.7.96-beta.4` was the fourth beta pre-release of the v0.7.96 line.
Beta.4 shares manual and automatic compaction summary policy:
`compaction.reasoning` applies to both paths independent of the main turn's
effort, defaulting to disabled thinking where supported (always-thinking
models use the side-query low-effort resolver). Manual compaction honors the
effective Session provider/model without carrying a switched provider's model,
records lineage `reason: 'manual'`, and REPL `/compact` clears the UI only
after a durable save. Successful compaction reports and
`context.compaction.finished` optionally carry bounded `summaryRequests` (one
record per physical summary call, including map/reduce) and `commitMs`. The
beta.3 WFP probe repair, credential-bridge retirement, and all earlier
contracts are retained. npm publication remains a manual maintainer step.

## v0.7.96-beta.3 Release Record

`v0.7.96-beta.3` was the third beta pre-release of the v0.7.96 line.
Beta.3 repaired Windows WFP probe allocation in KodaX doctor and the bundled ASRT 0.0.65 dependency. SDK installs with `--ignore-scripts` received the repair. Authenticated credential/Host Tool bridge takeover retires the old RPC connection so clients can reconnect and resume live scoped leases without replaying dispatched tools. Production and source-test TypeScript checks are separate; public SDK entry points remain unchanged.

## v0.7.96-beta.2 Release Record

`v0.7.96-beta.2` is the second beta pre-release of the v0.7.96 line. It
retains the full beta.1 contract and adds long-session context-boundary
recovery plus Provider correctness fixes: a confirmed upstream context
overflow permits one generation retry after persisted history reduction
without replaying tools, protected tool-output previews persist as durable
artifacts, bundled Provider credential scopes stay shared across SDK, Agent
summaries, CLI, and Runtime Worker requests (Issue 332), structured Child
Agent Provider failures survive Actor settlement (Issue 330), custom Provider
credential verification honors exact run-scoped authority (Issue 331), and
tool-free side queries omit empty `tools` arrays for strict vLLM gateways
(Issue 329). npm publication remains a manual maintainer step.

## v0.7.96-beta.1 Release Record

`v0.7.96-beta.1` was the first beta pre-release of the v0.7.96 line. It
retains
the full alpha.7 contract — FEATURE_297 permissions, the ADR-070/Issue 326
Windows concurrency stabilization (`sandboxRuntime:11`, native protocol/setup
generation 10), interactive stale-setup self-healing, responsive recovery
status, and host-control-plane doctor guidance — and adds the Issue 328 Linux
glibc 2.28 fix: x64/arm64 FEATURE_295 native text authorities compile with
Rust 1.98.0 in digest-pinned `manylinux_2_28` builders, and CI/release lanes
reject any staged addon requiring a `GLIBC_*` symbol newer than 2.28. npm
publication remained a manual maintainer step.

## v0.7.96-alpha.7 Release Record

`v0.7.96-alpha.7` completes the post-alpha.5
Windows/Bash recovery line without adding a command lock, queue, or broader
permission restriction. Canonical roots converge stable capability ACEs while
each command token selects its exact authority; every Windows shell receives a
private Temp child; a failed runner/controller broker generation is detached
from reuse; and SDK/daemon Bash forwards the existing host-boundary authorization
callback. Portable Bash cleanup/output settlement and bare `kodax -r`
Bun/Windows raw-mode handoff are also corrected. Windows `sandboxRuntime:11`,
native protocol/setup generation 10, `runtimeAutoModeGuardrail:5`, and
`sharedSessionSettings:2` remain the released contract. Interactive Windows
startup also self-heals stale setup state through the setup-only boundary,
current markers take a fast path, and doctor is explicitly invoked from the
host terminal or `/sandbox`, not through Bash. npm publication remained a
manual maintainer step. Embedded native manifests retain their exact
protected-cache hash generation across later npm-link rebuilds, and opaque
nested shell syntax reaches exact Exec Policy plus the normal host-boundary
decision instead of a parser-generated hard forbid.

## v0.7.96-alpha.6 Release Record

`v0.7.96-alpha.6` is the GitHub pre-release at `a71d2b98`. It contains the
protocol-10/setup-generation-10 admission and concurrency correction, exact
native generation pinning, explicit execution-proving doctor, host-boundary
authorization forwarding, and the bare `kodax -r` input handoff fix. It
predates alpha.7's interactive stale-setup self-healing, responsive recovery
status, and host-control-plane doctor guidance. npm publication remained manual.

## v0.7.96-alpha.5 Release Record

`v0.7.96-alpha.5` is a GitHub pre-release. It ships `FEATURE_297` and
stabilizes Issue 326: four canonical permission profiles (Plan, Edits,
Auto[LLM], Full Access) replace the legacy Plan/Edits/Auto[RULES]/Auto[LLM]
shape, shell containment is sandbox-first with Exec Policy and Auto review
only at a proven host boundary, and the Windows sandbox drops every
machine-global admission mutex, command-lifetime coordinator, and queue.
Native shell protocol 10/setup generation 10 keeps stable root/clause capability
SIDs, makes broad setup-owned roots verify-only during ordinary admission,
lets the command token select its authority, uses a
private per-command Temp child, and retains protected two-phase setup plus
independent per-command token/pipe/Job lifecycles; missing current-hash
native artifacts self-heal through atomic publication; and Runtime daemon
upgrades become SemVer-bounded (idle older daemon replaced, busy one left
running with a recoverable boundary, newer one never downgraded). Windows
`sandboxRuntime:11`, `runtimeAutoModeGuardrail:5`, and
`sharedSessionSettings:2` are unchanged from the alpha.4 design. npm
publication remains a manual maintainer step.

## v0.7.96-alpha.3 Release Record

`v0.7.96-alpha.3` is a GitHub pre-release. It ships the v2 scoped Provider
credential broker (ADR-068) and bounded shared-daemon client inventory
(`daemonClientInventory:1`) without a new FEATURE ID: shared-daemon native,
constructed, and workflow Agent turns require an explicit scoped credential
binding and fail closed without one, External Agents keep their independent
`credentialRef` plane, Agent authority wire records are closed against
unknown fields, and a v2 client fails closed against an older daemon. It
closes no tracked issues and changes no capability version beyond the new
daemon inventory capability. npm publication remains a manual maintainer
step.

## v0.7.96-alpha.2 Release Record

`v0.7.96-alpha.2` is a GitHub pre-release hotfix on top of alpha.1. It
restores the Windows boot-identity PowerShell resolution helper that the
FEATURE_295 cleanup deleted while its last caller stayed (Issue 325): on
alpha.1, every Windows exit settlement crashed with
`windowsAclPowerShellExecutable is not defined` and left sandbox cleanup
`unverified`. The hotfix ships no feature or protocol changes; Windows
`sandboxRuntime:6`, `runtimeExitSettlement:2`, and `crashOutcomeModel:2` are
unchanged, and npm publication remains a manual maintainer step.

## v0.7.96-alpha.1 Release Record

`v0.7.96-alpha.1` is a GitHub pre-release. It ships `FEATURE_295` and
`FEATURE_296`, closes Issues 303-320 (except the Open residuals listed below),
and advances Windows `sandboxRuntime` to `6` (`runtimeExitSettlement:2` and
`crashOutcomeModel:2` unchanged). npm publication remains a manual maintainer
step.

`FEATURE_295` (ADR-066) separates trusted text transactions from platform
shell containment on Windows, Linux, and macOS: controlled text tools commit
in the trusted KodaX Runtime with final identity policy, a cross-Runtime
per-file kernel lock, revision CAS, and flushed atomic replacement, while
Windows shell commands keep ASRT for network/account services and run through
the native restricted-token runner (native shell protocol version 7). Existing
Windows installations run `kodax sandbox setup` once for the account/SID
cutover; missing migration state blocks only native shell admission.

`FEATURE_296` (ADR-067) replaces the local tool-result capacity hard gate with
capacity-debt admission and a bounded recovery ladder: executed
`tool_use`/`tool_result` pairs always commit, over-budget batches record
`capacityDebt` metadata, compaction relieves the debt, the output reserve
shrinks floor-bounded (3000), irreducibly oversized fresh input degrades to a
paged volatile pointer, and local capacity terminals classify as
`failureKind: "context_capacity"` with structured `contextTokens`.

Issues 256, 307, 308, 309, and 321-324 remain Open and documented in
`KNOWN_ISSUES.md`; none block this pre-release.

The release checklist is [docs/release.md](release.md#v0796-alpha1-release-preparation).
The completed F295 human verification is
[FEATURE_295_v0.7.96_TEST_GUIDE](test-guides/FEATURE_295_v0.7.96_TEST_GUIDE.md).
The completed F296 human verification is
[FEATURE_296_v0.7.96_TEST_GUIDE](test-guides/FEATURE_296_v0.7.96_TEST_GUIDE.md).

---

## v0.7.79 Release Record

The `@kodax-ai/kodax@0.7.79` release (tagged `bbdc12c0` on 2026-08-04,
published to npm) includes completed `FEATURE_281` and `FEATURE_284` plus the
Runtime Session observation/export/diagnostic,
event-coalescing, standalone child-process, lineage, shell cleanup, packaged
sidecar, provider-compatibility, setup, and Windows ASRT fixes recorded in
`CHANGELOG.md` and `KNOWN_ISSUES.md`.

`FEATURE_280` was explicitly rescheduled to `v0.7.81` on 2026-08-03, then to
`v0.7.86` on 2026-08-04. It is not
included in the release claims, and the v0.7.79 feature design,
this tracker, the release checklist, and the README release notes were updated
together with that decision.

The same release contains a non-Feature release-hardening addendum. Issue 257
delivers the evidence-checked ordinary-conversation projection without changing
raw transcript audit semantics. Issue 256 was explicitly rescheduled to
`v0.7.85` on 2026-08-07 and is not part of this release: snapshot-based
Windows ancestry cannot prove descendant closure after an intermediate parent
exits, so spawn-time Job Object containment and a host-issued Worker owner
lease are required in v0.7.85.

The release checklist is [docs/release.md](release.md#v0784-release-preparation).
The completed F281 human verification is
[FEATURE_281_v0.7.79_TEST_GUIDE](test-guides/FEATURE_281_v0.7.79_TEST_GUIDE.md).
The completed F284 Qwen Token Plan verification is
[FEATURE_284_v0.7.79_TEST_GUIDE](test-guides/FEATURE_284_v0.7.79_TEST_GUIDE.md).

---

## v0.7.90 Release Record

`v0.7.90` is a stabilization release with no new feature slot. It carries
workspace-session orderly retirement after RPC timeout, the reset-grace cleanup
deadline, diagnosable daemon Error/AggregateError/cause details, direct physical
clone provenance with topology-correct archive markers, and provider-valid
object schemas for run-scoped tools. These are intentional Runtime/sandbox,
Agent lineage, Coding runtime, and REPL persistence system-code fixes; no
fail-closed safety boundary is weakened.

The release checklist is [docs/release.md](release.md#v0790-release-preparation).

---

## v0.7.95 Release Record

`v0.7.95` is a non-Feature maintenance release. It closes Issues 301 and 302
plus the Windows sandbox recovery layer, and advances Windows
`sandboxRuntime` to `5` and `runtimeExitSettlement` to `2`
(`crashOutcomeModel:2` unchanged).

Windows sandbox cleanup is self-healing: the machine-global cleanup Job is
recoverable across reboots, recovery tickets repair without operator input,
background retries observe the exact daemon and supervisor process
generations, and dynamic worktrees register their cleanup policy at creation.
Same-boot `unconfirmed-owner` recovery retries automatically and clears only
after an exact sandbox-user SID-idle proof.

Issue 301 reclaims learning locks whose owner data is stale zero-byte,
malformed, or truncated through unchanged bytes/stat verification, and
restores the terminal after fullscreen TUI teardown. Explicit Skill execution
separates exact canonical user input from execution overlays, rejects
multiple active references, and treats `PreToolUse` failure as a denial.
Terminal Run persistence failure publishes `unknown` (or
`run_settlement_not_persisted`) and invalidates live Session observations
when no durable event can be committed; a terminal status rename that
commits before later cleanup throws is reread once and emitted exactly once.

Issue 302 delays the coding runtime's public `onComplete` completion signal
until extension completion and asynchronous result finalization have produced
the authoritative `KodaXResult`, including the lost-executor-Promise fallback
path. A2A responses and other completion subscribers can no longer observe an
empty successful answer before the coding result settles.

Issue 256 remains Open: this slice does not prove descendant closure after an
intermediate parent exits. FEATURE_287 remains planned for a later 0.8.x slot
and is not shipped here.

The release checklist is [docs/release.md](release.md#v0795-release-preparation).

---

## v0.7.94 Release Record

`v0.7.94` is a non-Feature maintenance release. It closes post-v0.7.93
sandbox and host-lifecycle gaps without changing capability versions.

Runtime `write`, `edit`, `multi_edit`, `insert_after_anchor`, and `undo` may
overlap a compatible live Bash lease because snapshot and commit run through
the same ASRT workspace policy. Covered workspace targets fail closed when
that sandbox is unavailable. Hard-linked targets are rejected. Backup
identity comes from the opened helper. Worktree Git drain stays fail-closed
when process-tree completion is unprovable. A missing workspace directory
omits the concurrent text sandbox at Run start instead of aborting the Run.

Issue 300 replaces Windows sandboxed git wildcard trust with authorized repo
roots, including linked-worktree and submodule backlinks. The v4 capability
exposes `gitSafeDirectory: authorized-repo-roots` as a stale-daemon marker.

Scheduled daemon shutdown reports failed cleanup instead of a safe stop.
Runtime advertises `conversationHistory:2` for topology-transparent managed
context and direct clone provenance.

Explicit Skill invocation (`/<name>`, `/skill:<name>`) is independent of
model discovery. `disable-model-invocation` only blocks the model `skill`
tool; structured `skillInvocation` provenance follows Workflow and child
execution, and a model-authored slash token cannot bypass that fence.

Run terminal settlement observes every finalization rejection. Durable
terminal status remains authoritative if only event publication fails. Total
terminal persistence failure reports `unknown` /
`run_settlement_not_persisted` and keeps the Session fenced. Daemon
disconnects expose typed connection facts. After admission, hosts recover
through `runs.get(runId)` / `runs.await(runId)` and never replay
`runs.start()`.

Issue 256 remains Open: this slice does not prove descendant closure after an
intermediate parent exits. FEATURE_287 remains planned for a later 0.8.x slot
and is not shipped here.

The design and acceptance contract are
[v0.7.94](features/v0.7.94.md),
[Issue 300 v0.7.94](test-guides/ISSUE_300_v0.7.94_REGRESSION_GUIDE.md), and
[Runtime daemon recovery](test-guides/ISSUE_RUNTIME_DAEMON_RECOVERY_v0.7.94_REGRESSION_GUIDE.md).

Sandboxed text-helper stdin failures stay on the operation Promise.
Linked-worktree and submodule relationship files are read through strict byte
bounds before git trust. Invalid Skill `allowed-tools` entries and malformed
hook JSON are diagnosed. `PostToolUse` still runs if an embedder result
observer throws.

The release checklist is
[docs/release.md](release.md#v0794-release-preparation).

---

## v0.7.93 Release Record

`v0.7.93` is a non-Feature maintenance release. It closes three post-v0.7.92
Runtime/LLM correctness gaps without changing capability versions.

Issue 297 keeps the 170-second orderly daemon-exit budget for genuinely slow
cleanup, but no longer spends that window after the exact Windows daemon has
already persisted a terminal failed shutdown outcome. Settlement observes that
durable evidence while waiting for process exit and enters the existing exact
PID/start-identity, Job-containment, and ACL-recovery path immediately.

Issue 299 recovers previous-boot foreign Windows ACL markers only after a
changed boot identity and a machine-lock recheck prove every marker has a
canonical non-current boot identity. Recovery is recorded before marker
removal. Same-boot, mixed, unreadable, or identity-free markers remain
fail-closed.

Issue 298 classifies Anthropic/OpenAI `APIUserAbortError` objects by isolated
SDK class identity when the request signal is already aborted, so managed Stop
retains its interrupted terminal before credential redaction.

Issue 256 remains Open: this slice does not prove descendant closure after an
intermediate parent exits. FEATURE_287 remains planned for a later 0.8.x slot
and is not shipped here.

The design and acceptance contract are
[v0.7.93](features/v0.7.93.md),
[Issue 297 v0.7.93](test-guides/ISSUE_297_v0.7.93_REGRESSION_GUIDE.md),
[Issue 298 v0.7.93](test-guides/ISSUE_298_v0.7.93_REGRESSION_GUIDE.md), and
[Issue 299 v0.7.93](test-guides/ISSUE_299_v0.7.93_REGRESSION_GUIDE.md).

The release checklist is
[docs/release.md](release.md#v0793-release-preparation).

---

## v0.7.92 Release Record

`v0.7.92` is a non-Feature maintenance release. It closes the live-daemon
orphan filesystem-effect ticket and recorded-release owner path, and it
corrects managed terminal ordering so Session persistence precedes completion
while repo/task projections no longer hold the Run. Queue tickets share a token
with the exact coordinator lock and heartbeat while waiting. Effect release
records a token-scoped durable marker first. Runtime treats the managed
executor Promise as terminal authority and advertises `sandboxRuntime:4` plus
`crashOutcomeModel:2` so idle older daemons are replaced. Issue 296 makes
resumed TUI history canonical-first: `uiHistory` may overlay display metadata
but cannot suppress Session messages. Presentation-only `agent-completed` and
legacy `task-completed` events stay host-owned when a non-empty CLI
`uiHistory` exists. Issue 256 remains Open: this slice does not prove
descendant closure after an intermediate parent exits.

The design and acceptance contract are
[v0.7.92](features/v0.7.92.md),
[Issue 256 v0.7.92](test-guides/ISSUE_256_v0.7.92_REGRESSION_GUIDE.md), and
[Issue 296 v0.7.92](test-guides/ISSUE_296_v0.7.92_REGRESSION_GUIDE.md).

The release checklist is
[docs/release.md](release.md#v0792-release-preparation).

---

## v0.7.91 Release Record

`v0.7.91` adds the local `runtimeExitSettlement:1` SDK contract and
`settleKodaXRuntimeExit()` high-level transaction. Complete exits now persist
exact-owner intent before stop, can resume before a host starts owner
reconciliation, and can autonomously repair a verified empty Windows Job plus
matching ACL residue. Replacement owners, PID reuse, foreign markers, and
same-boot unverifiable macOS/Linux process trees remain fail-closed. After an
OS reboot, a durable boot-identity change proves the retained POSIX tree cannot
still be running and allows exact old owner/state/policy recovery. This
maintenance capability does not add a new remote daemon handshake requirement.
The release also makes provider output replacement an SDK-owned segment
projection and bundles lazy Anthropic/OpenAI SDK dependency graphs into
standalone binaries; raw Runtime journals remain the audit authority.

The design and acceptance contract are
[v0.7.91](features/v0.7.91.md) and
[Issue 295](test-guides/ISSUE_295_v0.7.91_REGRESSION_GUIDE.md).

The release checklist is
[docs/release.md](release.md#v0791-release-preparation).

---

## v0.7.89 Release Record

`v0.7.89` releases FEATURE_293's resilient zero-service web search fallback
and FEATURE_294's first-class run-scoped Host Tools. Issue 293's managed-context
projection fix is the accompanying REPL/runtime patch: replaceable context is
transparent to ordinary topology and pagination, while physical audit history,
genuine duplicate content, and unverifiable branches remain protected.

FEATURE_293 uses bounded DuckDuckGo HTML → Bing RSS → Bing HTML attempts with
truthful failure diagnostics, normalized direct URLs, `freshness: unknown`, and
isolated explicit endpoint behavior. FEATURE_294 materializes leased Host Tools
outside `TOOL_REGISTRY`, adds a cache-stable host capability catalog line,
dispatches registry-first, revokes fail-closed, rejects collisions, and supports
exact A2A `host:` capability authorization. No shell or sandbox system code is
changed by this release.

The release checklist is [docs/release.md](release.md#v0789-release-preparation),
with human verification guides for
[Issue 293](test-guides/ISSUE_293_v0.7.89_REGRESSION_GUIDE.md) and
[FEATURE_294](test-guides/ISSUE_294_v0.7.89_REGRESSION_GUIDE.md).

---

## v0.7.88 Release Record

`v0.7.88` is a non-Feature Runtime/LLM/REPL hardening release. It ships the
Actor settlement convergence v2 durability boundary, bounded startup/resume
work and heavy-dependency bootstrap audit, bounded classifier-reason
diagnostics, stale learning-recovery dismissal after query submission, and
GLM-5.3 defaults for `zhipu-coding`, `zai-coding`, and `ark-coding` while
retaining `glm-5.2` and Ark's `glm-latest` alias. Issue 292 is resolved and
the known-issue summary is synchronized.

Issue 256's remaining Worker owner-lease boundary remains Open after v0.7.88;
this release assigns no replacement target. The release checklist is
[docs/release.md](release.md#v0788-release-preparation), and the human
verification guide is
[ISSUE_292_v0.7.88_REGRESSION_GUIDE](test-guides/ISSUE_292_v0.7.88_REGRESSION_GUIDE.md).

---

## v0.7.87 Release Record

`v0.7.87` is a non-Feature GLM provider compatibility release. It adds
GLM-5.3 metadata and reasoning behavior while preserving GLM-5.2 as a usable
route. `zhipu-coding` defaults to `glm-5.3`; `zai-coding` defaults to
`glm-5.2` and keeps `glm-5.3` for accounts with access. Both aliases send
`glm-5.3` / `glm-5.2` verbatim, without the invalid `[1m]` suffix. GLM-5.3
normalizes `off` / `none` to low effort because upstream thinking cannot be
disabled.

Issue 256's remaining Worker owner-lease boundary is not included and remains
Open after v0.7.87; this release assigns no replacement target. The release
checklist is [docs/release.md](release.md#v0787-release-preparation), and the
human verification guide is
[ISSUE_GLM53_v0.7.87_REGRESSION_GUIDE](test-guides/ISSUE_GLM53_v0.7.87_REGRESSION_GUIDE.md).

---

## v0.7.86 Release Record

`v0.7.86` is a non-Feature Runtime and Windows sandbox hardening release. It
adds atomic abandoned-inline-owner recovery, process-start identity records for
Runtime and learning locks, durable Windows ACL owner markers, cross-profile
recovery serialization, termination-proof-before-ACL-recovery, combined
lifecycle diagnostics, and fail-closed no-replay behavior when Shell effects
are not proven drained. POSIX workspace admission also stabilizes fresh
`KODAX_HOME` policy roots, waits only for workspace-local warm-up within the
Shell abort/deadline, and retires invalid cached sessions after lease-cleanup
failure. Issue 291 is resolved by the inline-owner recovery
slice. Issue 256 remains Open: its Worker owner-lease portion is not included
and was scheduled for `v0.7.87` in that release disposition.

The release checklist is [docs/release.md](release.md#v0786-release-preparation).

---

## v0.7.85 Release Record

`v0.7.85` is the combined memory, Runtime journal, containment, and startup
reliability release. It ships `FEATURE_289` review-drain reliability and
pipeline observability, `FEATURE_290` lesson/verdict production,
`FEATURE_291` Session-scoped Runtime Event Journals, and `FEATURE_292`
conversation-first Memory management. It also includes the non-Feature fixes
for Actor settlement convergence (Issue 282), learned-root and Agent Home
guardrails (Issues 285/286), terminal startup replay (Issue 287), idle
repo-intelligence Worker retirement (Issue 288), Windows sandbox/ACL safety,
custom-provider completion, and the related cross-layer regression coverage.

This release does not claim the remaining Worker owner-lease portion of Issue
256. That issue remains Open and is scheduled for `v0.7.86`; the release
records the boundary explicitly rather than treating daemon/per-effect Job
containment as proof of descendant closure for every Worker-owned child.
The release checklist is [docs/release.md](release.md#v0785-release-preparation).

---

## v0.7.84 Release Record

`v0.7.84` is a non-Feature Actor settlement-recovery hardening release. Agent
progress persistence is bounded to one in-flight write plus one latest
replacement, so terminal settlement cannot wait behind an unbounded progress
backlog. When durability becomes unknown, a same-owner Stop can reconcile the
late Actor snapshot, validate the owner fence, quiesce remaining turns, and
retry repair. Promise terminal facts outrank fallback callbacks after repair;
foreign owners, missing snapshots, and persistent storage failures remain
fail-closed. No-op quiescence avoids an unnecessary Session rewrite.

This release resolves Issue 282. It does not claim the Worker owner-lease
portion of Issue 256, which remains scheduled for `v0.7.85`; `FEATURE_287`
remains planned for `v0.7.93`. The release checklist is
[docs/release.md](release.md#v0784-release-preparation).

---

## v0.7.83 Release Record

`v0.7.83` is a non-Feature Windows daemon-containment hardening release. A
new Windows daemon is created suspended, assigned to a kill-on-close Job Object
before resume, and supervised from outside that Job until its active-process
count reaches zero. The SDK exports `waitForRuntimeDaemonShutdown()` and
advertises `daemonShutdownVerification:1`; CLI stop waits for both daemon and
supervisor exit. Legacy uncontained daemons remain explicitly unverified and
must be stopped and relaunched before a host requires this contract.

The release also closes the review-found Job-assignment failure path by
terminating a still-suspended process before closing its handles. This is a
runtime system-code fix, not a test-only or process-only change. The daemon
slice reduces Issue 256's scope but does not resolve the Worker owner-lease
portion, which remains scheduled for `v0.7.84`; `FEATURE_287` remains planned
for `v0.7.93`. The release checklist is
[docs/release.md](release.md#v0783-release-preparation).

---

## v0.7.82 Release Record

`v0.7.82` is a non-Feature runtime-causality patch. It releases the resolved
Issue 279/280/281 hardening without representing any planned feature as shipped:

- unfiltered daemon capability discovery composes live, complete MCP and Host
  Tool snapshots; explicit server filtering selects only its source and a
  legacy source reports incomplete/unknown discovery honestly;
- an observed managed Run Stop cooperatively fences later retry, continuation,
  guardrail, tool, and Run-admitted Actor work while preserving trusted
  Stop/Abort causality before credential redaction;
- input admission resolves the authoritative Run before mutable Session history,
  eliminating transient `data_changed` rejection during active interrupt and
  after-turn submission while retaining predecessor settlement and exact
  operation idempotency.

`FEATURE_287` remains planned for `v0.7.93`; Issue 256 remains scheduled for
`v0.7.84`. The release checklist is
[docs/release.md](release.md#v0782-release-preparation).

---

## v0.7.81 Release Record

`v0.7.81` is a non-Feature runtime-integrity patch. `FEATURE_287` was already
rescheduled from `v0.7.81` to `v0.7.88`; it is not presented as delivered here.
The `@kodax-ai/kodax@0.7.81` release records the following canonical interrupt
delivery contract:

- every Runtime-owned queued interrupt prompt is saved as its own canonical
  Session user entry before delivery is published;
- the durable `run.input.delivered` event and `runs.get()` interrupt status
  expose the exact physical `entryId` for each delivered queue item, including
  after compaction, replay, and Runtime restart;
- an ordered multi-input drain keeps separate user-message boundaries and maps
  each queue id to its own entry; missing/ambiguous provenance or persistence
  failure fails delivery closed rather than publishing an unverifiable result.

The release checklist is [docs/release.md](release.md#v0781-release-preparation).

---

## v0.7.80 Release Record

`v0.7.80` is a debug/patch release. `FEATURE_278/279/282/283/285` were explicitly
rescheduled to `v0.7.85` on 2026-08-04 (designs stay in
[features/v0.7.80.md](features/v0.7.80.md)); `FEATURE_287` was rescheduled from
`v0.7.81` to `v0.7.88` on 2026-08-05, leaving `v0.7.81` empty. The `@kodax-ai/kodax@0.7.80` release
contains the non-Feature hardening recorded in `CHANGELOG.md`,
`KNOWN_ISSUES.md` (Issue 275 resolved), and
[docs/release.md](release.md#v0780-release-preparation):

- the CLI honors `worker.configuredA2A` in `~/.kodax/config.json`, creating a
  Worker-hosted embedded Runtime that loads the configured A2A plane inside the
  Worker owner (rejecting configured MCP servers or Extensions that cannot
  cross the Worker boundary), with daemon-style transport sanitization of run
  options;
- a structured `RunnerIterationLimitError` failure plus a 500-iteration
  per-invocation panic fuse for one uninterrupted managed tool loop (idle-yield
  resumes reset the counter; the managed-task lifecycle stays unbounded);
- Issue 275 Auto permission fix (ordinary search scopes / trusted tool
  side-effect metadata stay deterministic; `max_tokens`-truncated classifier
  retries with a 1024-token budget);
- managed-run repetition-loop prevention, restored parallel review, and
  tightened parallel delegation guidance.

The release checklist is [docs/release.md](release.md#v0780-release-preparation).

---

## 2026-08-04 v0.7.80+ Roadmap Reschedule

At explicit user direction, every planned `v0.7.x` feature moves back by five
minor versions so the next several slots can serve as release/debug buffer:

- `FEATURE_278`, `FEATURE_279`, `FEATURE_282`, `FEATURE_283`, `FEATURE_285`:
  `v0.7.80` -> `v0.7.85`.
- `FEATURE_280`: `v0.7.81` -> `v0.7.86` (follows its 2026-08-03 move from
  `v0.7.79` to `v0.7.81`).
- `FEATURE_265`: `v0.7.85` -> `v0.7.90`.
- `FEATURE_105`: `v0.7.90` -> `v0.7.95`.
- `FEATURE_225` stays at `v0.7.100` (InProgress, unchanged).

The design documents keep their per-version homes
(`docs/features/v0.7.80.md`, `v0.7.85.md`, `v0.7.90.md`) with updated
Status/Target fields; `v0.7.80`, `v0.7.81`, and `v0.7.82` are debug/patch slots.
Issue 256 remains scheduled for `v0.7.85` (bug fix, not a feature).

---

## 2026-08-04 Virtual-Provider Split

`FEATURE_287` was created to split the virtual-Provider work (previously
planned as a single `FEATURE_105`) into two independently releasable features
at explicit user direction:

- `FEATURE_287` (v0.7.88): virtual-Provider skeleton + **Advisor mode**
  (host-owned escalation triggers, no model-visible consult tool), shipped
  first; design in [v0.7.88](features/v0.7.88.md).
- `FEATURE_105` (v0.7.95): **MoA mode** on the same skeleton; design remains in
  [v0.7.90](features/v0.7.90.md).

Advisor mode validates the provider-neutral skeleton (effective-target
resolution, prepare/rebase, advisory transcript, physical-call ledger,
role-separated cache) with one real mode before MoA adds parallel fan-out.

---

## 2026-08-07 v0.7.85+ Roadmap Reschedule

At explicit user direction, every planned `v0.7.x` feature at `v0.7.85` and
later moves back by five minor versions so the next several slots can serve as
release/debug buffer:

- `FEATURE_278`, `FEATURE_279`, `FEATURE_282`, `FEATURE_283`, `FEATURE_285`:
  `v0.7.85` -> `v0.7.90`.
- `FEATURE_280`: `v0.7.86` -> `v0.7.91`.
- `FEATURE_287`: `v0.7.88` -> `v0.7.93`.
- `FEATURE_288`: `v0.7.89` -> `v0.7.94`.
- `FEATURE_265`: `v0.7.90` -> `v0.7.95`.
- `FEATURE_105`: `v0.7.95` -> `v0.7.100`.
- `FEATURE_225`: `v0.7.100` -> `v0.7.105` (InProgress).

The design documents keep their per-version homes
(`docs/features/v0.7.79.md`, `v0.7.80.md`, `v0.7.85.md`, `v0.7.88.md`,
`v0.7.89.md`, `v0.7.90.md`, `v0.7.100.md`) with updated Status/Target fields;
`v0.7.85`, `v0.7.86`, `v0.7.88`, and `v0.7.89` return to debug/patch slots.
Issue 256 remains scheduled for `v0.7.85` (bug fix, not a feature).

---

## 2026-08-07 FEATURE_289 Addition

`FEATURE_289` (Memory Review Drain Reliability + Pipeline Observability, `v0.7.85`,
design in [v0.7.85](features/v0.7.85.md#feature_289-memory-review-drain-reliability--pipeline-observability))
was added at explicit user direction after a multi-agent adversarial audit of the
governed memory pipeline found that episode review has never completed since
v0.7.68: on a real machine 1377 review jobs accumulated (1312 pending with zero
provider attempts, 64 completed all eligibility discards, zero `decision.json`)
because drains are fire-and-forget and short-lived processes exit before the
LLM judge returns. `v0.7.85` therefore carries one feature alongside Issue 256
instead of remaining a pure debug/patch slot. Scope is the P0 reliability and
observability package only; review-admission widening and lifecycle-command
wiring were explicitly deferred pending user review.

---

## 2026-08-08 FEATURE_290 Addition + FEATURE_289 P2-a Merge

`FEATURE_290` (Memory Lesson and Verdict Production + failedWithLesson
Admission, `v0.7.85`, design in
[v0.7.85](features/v0.7.85.md#feature_290-memory-lesson-and-verdict-production--failedwithlesson-admission))
was added at explicit user direction as the improved replacement for the
deferred P1 "review-admission widening" proposal. A replay-dataset probe
over the 1332 real pending review jobs showed admission was never the
bottleneck (lesson rate 3.1%; zero verdicts in 1333 evidence entries), so
F290 fixes lesson/verdict production structurally, admits `failedWithLesson`
additively, keeps failedWithLesson-derived proposals in the human approval
queue deterministically, and validates with an offline replay eval instead
of a multi-week production baseline. It shares `v0.7.85` with FEATURE_289
and Issue 256. The same day, P2-a (dead review-inbox rewind/fence removal)
was merged into FEATURE_289 as its §3.8; the remaining P2 dead-code cleanup
(`truncate.ts` / `memory-section.ts` / `purgeRef` deprecation) and
`/memory forget|archive` wiring stay deferred.

Note: the uncommitted "v0.7.89+ roadmap slide into 0.8.x" in
`docs/features/` (mapping `v0.7.(90+n) -> v0.8.n`; F265 -> `v0.8.5`,
F280 -> `v0.8.1`, old `v0.8.5` -> `v0.9.5`) does not cover `v0.7.85`;
F289/F290 stay at `v0.7.85`. The broader FEATURE_LIST sync for that slide
(F265/F280/F105/F225/007/030/093 rows, the near-term chain, and the
per-version distribution) remains pending with the slide itself.
---

## v0.7.78 Release Record

`FEATURE_263` now implements the full evidence-gated background Skill Learning
Loop: non-blocking durable review, immutable unified decisions, fenced
effectively-once Memory/Skill actions, project-scoped declarative canaries,
verified use/outcome attribution, canonical record-gated discovery, complete
Learning Center controls, and truthful inline/Worker/daemon capability parity.
The final hardening also adds session-wide all-root atomic preflight, exact
durable identity/payload/owner gates, decision-pinned carriers with
completion-after-all-receipts, and Memory-required/Skill-optional recovery for
older v2 artifacts. It is not a Ready-only MVP. Layer 1 build and automated
verification pass. The recorded 14-core-file scoped coverage run measured
86.39% line coverage; the current documented F263 cross-layer regression
matrix passes 487 tests with one optional case skipped across 23 files, and the
complete fast/unit/contract/system suite passes.
The human guide is
[FEATURE_263_v0.7.78_TEST_GUIDE](test-guides/FEATURE_263_v0.7.78_TEST_GUIDE.md).

`FEATURE_276` now implements complete first-run split-configuration onboarding:
missing core/MCP/Extensions/A2A active files and annotated templates are created
without overwriting existing files, legacy integration declarations are
preserved, and CLI/REPL share one provider/path/command/shortcut guide. The
custom-only metadata wizard explains every field without collecting secrets.
The implementation review additionally makes help return before startup
side effects, prevents `KODAX_PROVIDER` from bypassing first-run initialization,
validates every existing active split config before writing, and fences
concurrent migration/provider writes. The root-owned A2A schema is injected
without reversing package dependencies, pending legacy MCP/Extensions are
validated as one preflight inside the public migration entry, and all
cooperating KodaX core writers—including startup self-healing and legacy
cleanup—share one lock plus revision recheck. Installed templates show the
actual `KODAX_HOME`.
Built-process tests cover help, real initialization, authoritative invalid
configuration failure, mid-wizard EOF, and `--custom`; the suite is part of the
normal system/CI gate. The full verification record remains with the feature.
The human guide is
[FEATURE_276_v0.7.78_TEST_GUIDE](test-guides/FEATURE_276_v0.7.78_TEST_GUIDE.md).

`FEATURE_277` implements the v0.7.78 permission correction defined in its
design: exact safe operations bypass classifier latency, remaining actions are
reviewed against bounded user intent and precise side effects, approval timeout
cancels only the current execution with recovery guidance, classifier failure
uses one retry plus Accept-edits fallback, and ASRT becomes optional execution
containment rather than permission authority. Its verification record and human
guide are maintained in
[FEATURE_277_v0.7.78_TEST_GUIDE](test-guides/FEATURE_277_v0.7.78_TEST_GUIDE.md);
normal REPL history stays quiet and `/sandbox` is the explicit diagnostics entry.

All three features are `Completed` and shipped in v0.7.78 on 2026-07-29. The
previously missing current-policy release runners were closed as Issue 235:
F263 revision `f263-v0.7.78.2` and F277 revision
`f277-v0.7.78.2` froze the initial exact production bytes, cases, routes, scorer,
budgets, resumable raw output and blind-review packets. Their paid calls
required explicit owner authorization, and the final integrated regression
matrix remained a version-level gate rather than a Feature lifecycle state.

The authorized `f263-v0.7.78.2` pilot then exposed Issue 236 and stopped after
four calls without panel expansion. The minimal production prompt/schema fix is
retained as historical evidence. The authorized F263 `.3` safety panel then
found no credible high-severity harm and no negative project canary, while all
nine positive raw decisions selected `project_canary`. It also exposed Issue
237: six of those nine positive decisions were downgraded solely because the
production prompt/tool schema omitted the validator's lowercase hyphenated-slug
constraint. The strict validator and learning policy remain unchanged; the
minimal protocol clarification is tracked by replacement revisions
`f263-v0.7.78.4` and `f277-v0.7.78.4`. Both bound the corrected bytes to the
same exact release-candidate SHA before publication. These release-gate results
did not roll completed Feature lifecycle records back into implementation
status.

---

## v0.7.77 Release Record

`@kodax-ai/kodax@0.7.77` contains the engineering-complete F274/F275
implementation. F274 gives AMA one shared six-pattern adaptive playbook,
validated optional `quality_strategy` metadata, bounded Runtime-derived
`PatternTrace`, and Sidecar-aligned evidence without complexity-driven Workflow
activation, fixed Agent topology, or a second quality gate. F275 replaces the
timing-ineffective F260 semantic prefetch with sparse foreground intervention
after tool failure, verification failure, or committed compaction while F228
remains the sole durable memory authority.

The release also adds public `kimi-k3`, prompt-cache diagnostics, provider
default-model resolution before Auto preflight, default-model catalog
deduplication, active-run interrupt finalization hardening, the final
child-runtime cache/context identity and Actor capability fixes, a
host-configurable Shell Execution Contract, compaction-safe request-only
managed context, stable root/child Provider cache affinity across physical
requests and resume, official Codex/Gemini CLI cache-usage preservation,
ACP/native-CLI session isolation with fail-closed process exits, and
terminal/schema/memory integrity hardening. Package metadata was synchronized
at `0.7.77`; the release-evidence commit passed Node 20/22, Unix Runtime
socket, Windows Shell Contract, and packaged Electron CI before tagging.
The frozen F274 `f274-v0.7.77.6` Layer 2/3 evaluation and F275
`f275-v0.7.77.3` pilot completed against clean commit `25d5521e`; the three
final blinded stage reviews recorded `recommend-ship`, and the joint owner
decision is `SHIP`. F274's budgeted production playbook plus
`quality_strategy` delta is
2,985 bytes (2,425 prompt bytes plus 560 `spawn_agent`/`followup_task`
tool-schema bytes), candidate simple tasks stayed solo
in 6/6 cells, and accidental Workflow activation was zero. F275 deterministic
B/C preserved the post-compaction compatibility constraint in 4/4 cells while
all four selector calls remained silent. The semantic selector remains experimental
and host opt-in; no task-effect/default-on, token, or latency improvement is
claimed. Git tag `v0.7.77`, the GitHub Release, and npm publication completed
on 2026-07-27.

---

## v0.7.76 Release Record

`v0.7.76` introduces no Feature ID. It refreshes Kimi Code after `k3-256k`
became an independent official Model ID: `kimi-code` defaults to the direct
256K route, while `kimi-for-coding` remains selectable for K2.7 Code beside
`k3` and `kimi-for-coding-highspeed`. The release also aligns K3 effort,
media-capability, and nominal quota metadata with the official model contract
and exercises all four subscription routes through gated live smoke tests.

---

## v0.7.75 Stabilization Record

`v0.7.75` introduces no Feature ID. It is the SDK stabilization candidate for
Windows GUI background-process hardening and Sidecar/Runtime completion
correctness. Runtime
Worker-reachable non-interactive child processes request hidden Windows
consoles, while explicit editor, terminal, and PTY paths remain unchanged. The
bundle build audits the published worker surface and the packaged Electron
smoke executes 20 ordinary queries with a console-visibility probe.

The same candidate accepts optional post-completion offers, reserves blocked
for required clarification, publishes budget-approval state only for an
eligible revision, and preserves structured blocked reasons across Runtime
persistence and daemon boundaries. The release path audits those guards in the
exact npm tarball.

Packaged KodaX Space regression on Windows 10 and Windows 11 remains a
non-blocking product follow-up and does not gate tag, package build, or npm
publication. This release slot also preserves the 2026-07-12 roadmap decisions;
FEATURE_263 is planned for `v0.7.78`.

---

## v0.7.74 Completion Record

`273` separates the model coordination wait from the durable Actor telemetry
stream. The model tool now has one bounded timeout, wakes only for scoped
mailbox/user/interruption/timeout activity, and returns an acknowledgement;
Runner and idle-yield boundaries inject authenticated Agent evidence with the
correct synthetic/user authorship and post-transcript completion receipt. Raw
event replay and long-poll remain unchanged for Runtime/SDK/daemon consumers.
The closure review added crash recovery for unacknowledged root completions,
same-process queue deduplication by child `turnId`, and explicit Goal-wrapper
propagation of the Runner yield marker.

`272` replaces the model-window/rolling-chunk large-compaction behavior with a
shared always-on policy, percentage/absolute minimum threshold, effective-tail
protection, full eligible-prefix coverage, atomic query-ledger checkpoints,
cache-stable summary requests, context-owned canonical events, and bounded
Runtime transcript paging. KodaX Space consumes the same SDK policy, isolates
root/child telemetry, reconstructs oversized transcripts through pages/chunks,
and labels root provider input separately from visible transcript history.
The final adversarial review closed managed-path event/token drift, prevented
protected raw queries from being duplicated into the ledger, rebased persisted
anchors after attachments, and made Space use paging without first attempting a
monolithic transcript request. The closing review also made imperative Runtime
compaction emit one ordered start/finished/end lifecycle (including no-op
outcomes) and made Space display the SDK-resolved physical threshold instead of
reimplementing only the percentage/absolute minimum.
The post-implementation review additionally moved Actor terminal receipts to a
post-transcript-commit boundary, made acknowledged direct-child events
non-replayable, aligned repeated visible text to the latest canonical suffix,
and suppressed fallback success for unchanged or still-oversized candidates.
The final durable-recovery closure is implemented: exact pre-compaction
messages commit before memory eviction in both SA and AMA paths, child
compaction cannot mutate root lineage, and root Agents/SDK hosts share bounded
revision-bound transcript search and exact-read recovery. Persistent children
inherit the resolved compaction policy, keep exact history in a separately
minted hidden worker Session, and can search only that child lineage. Child
compaction telemetry remains context-scoped and cannot overwrite root
accounting. The closing adversarial pass also covered a
first-run Session compact before its routine snapshot, tentative revision
rollback, Runtime/REPL single-writer ownership, legacy checkpoint/placeholder
exclusion, short-ID false positives, sidecar flush failure, and daemon
capability-v3 parity.
Canonical config templates and `kodax_manual` now document the complete policy.
Automated compaction, lineage, SDK transport, daemon, Space adapter, typecheck,
and release-build evidence is recorded in the v0.7.74 feature design; human UI
and semantic summary checks remain in its release test guide.

The final release-candidate review also resolves Issue 105 and Issue 204.
Continue-most-recent now skips zero-message placeholders across Ink, Classic,
one-shot CLI, and coding-runtime discovery, preserves explicit IDs, and restores
the saved interactive workspace runtime. Auto mode immediately shows its known
LLM/rules engine and serializes per-Session setting writes so rapid Shift-Tab
cycling is last-action-wins without resetting a legitimate sticky rules fallback.
Human regression guides cover both closures before tagging.

---

## v0.7.73 Completion Record

`271` completed its original onboarding and classifier-input slice, then closed
the SDK public-contract work for the v0.7.73 release. A bare
interactive CLI with no valid provider selection or credential now enters a
metadata-only provider/model setup before Runtime startup; explicit
`kodax setup` reuses the same revision-checked atomic writer. Auto LLM now
rejects missing classifier identity before permission work, treats omitted
engine as the LLM default under Runtime ownership, and bounds historical
Runner context at the classifier API. The SDK closure is now implemented: root
and REPL entries export the typed resolver/loader, Session state owns the
speculative window (including zero), v3 capability negotiation safely upgrades
idle v1/v2 daemons while preserving minimum-version compatibility, and prompt-free
sideQuery diagnostics plus callback-lifetime guardrail spans make timeouts
observable. The classifier-input closure now also replaces historical results
with status-only metadata, deduplicates canonical history, unwraps portable
tool bridges, and gives MCP, constructed tools, and JavaScript extensions one
fail-closed semantic projection contract. High-impact built-ins expose bounded
operational facts rather than raw bodies; non-readonly empty projections require
an explicit exemption, common snake/camel SDK fields share one priority-safe
table, projector failures escalate, and Tier 0 runs before any opt-out. The
deterministic build, focused suites, full test suite, and GitHub release gates
completed the release validation on 2026-07-20.

---

## v0.7.72 Completion Record

`266` implementation and its zero-provider Layer 1 gate are complete: the
Runtime-owned Learning Center, learned-area store, lower-precedence learned
Skill discovery, daemon/Worker facade, `/learn`/status surfaces, notification
cursors, and hard-dispose persistence are covered by deterministic tests. It
shipped in v0.7.72 after the package, documentation, build, and release gates
were finalized.

`270` engineering implementation and release eval are complete:
native, Workflow-owned, and external Agent work share the Runtime-owned
Actor/Turn tree, scheduler, durable snapshot, canonical collaboration tools,
and output events. AMAW and the parallel legacy task lifecycles are retired. A
deletion/replacement review found and fixed native/external executor selection,
durable mailbox/history projection, capability-ceiling, shared-budget, and
stale-follow-up concurrency gaps, then closed accidental Workflow activation and
speculative Actor-output-read behavior found by the frozen eval. It also
corrected an unsafe migration premise:
pre-F270 native/default-Workflow active state was process-local and F258 records
lack exact session ownership, so recovery never guesses or re-parents legacy
work. The frozen Layer 2/3 driver, exact historical/current production-byte
fixtures, manifest-only gate, budget enforcement, raw-cell integrity checks,
and blind evidence packs are complete. The final isolated 227/227 focused suite
and full build pass. The authorized Layer 2 treatment is non-inferior in 29/30
blind pairs; Layer 3 is non-inferior in 5/6 journeys with no invalid-plan replay.
Estimated evaluated-revision spend is `$0.02550684`; engineering recommendation
is `recommend-ship`. F270 shipped in v0.7.72; the separate manual guide remains
evidence rather than a sign-off gate.

The 2026-07-18 Sidecar/Actor alignment follow-up is also complete. Terminal
verification now waits for both descendant termination and root-scoped
completion delivery, synthetic completion cannot replace real user intent, and
the verifier consumes bounded task/plan/tool/file evidence with explicit
confidence semantics. The final related Layer 1 gate passes 188/188; its
separate 32-call blind A/B is candidate 14/14 versus baseline 12/14 across the
seven valid cases and recommends ship without a credible false-revise
regression. The detailed raw-evidence paths and invalid-fixture analysis remain
in the v0.7.72 design document.

A post-implementation control-plane review also replaced the stale model-owned
`seen_by` forwarding field with Runtime-minted mailbox message IDs and
authenticated lineage, added cycle/depth/classification guards and per-turn
recipient limits, and made native/external Turn progress observable through the
existing Ink/Classic activity surface. Progress, list summaries, output
previews, and event retention are explicitly bounded; no legacy task registry,
second UI store, or duplicate compatibility tool was restored.
The post-review and interruption-cleanup gate passes 62/62 focused and 286/286
cross-layer tests, 88.79% core statement/line and 80.05% branch coverage, the
complete build, and the 2/2 zero-provider manifest check.

A final completeness audit keeps the seven-tool model command plane but makes
its observation and reversible-control semantics complete: `list_agents` now
offers visibility-safe filtering and bounded cursor pagination; `wait_agent`
returns a bounded, cursor-safe event batch; `agent_output` preserves legacy
artifact strings while adding executor-neutral metadata; and
`interrupt_agent(scope='subtree')` atomically cancels an invalidated branch
without retiring reusable Actor identities. Permanent subtree close is exposed
only through the trusted Runtime host. Pause, reopen, reparent, resource-budget
changes, and capability grants remain intentionally outside the model surface
because they respectively require a portable checkpoint, administrative
identity migration, user cost authority, or host security authority. The audit
also fixes the root-only ambiguity between the non-root `parent` alias and a
valid root child named `parent`.
The completeness-audit gate passes 62/62 focused, 285/285 Actor/Workflow/
storage/UI cross-layer, and 252/252 SDK/protocol regression tests. The five
core implementation files reach 89.47% statements/lines and 82.01% branches;
the complete package/bundle/Worker/DTS build and 2/2 zero-provider manifest
eval also pass.

The 2026-07-18 adversarial concurrency follow-up closed two final runtime
classes without restoring a legacy surface. F270 now installs each Turn's
AbortController in the same atomic start commit, makes closed Actors inert for
mailbox send/receive, skips terminal executor no-op persistence, advertises
`actorControlPlane v1`, and returns explicit SDK-upgrade/daemon-restart errors
for incompatible peers. The full and fallback Worker prompts now begin with an
authoritative current total/active Actor-capacity contract before any spawn
wave is announced, and explicit Workflow intent now
recognizes the product word in English, Chinese, Japanese, and Korean without
guessing from complexity. F266 now uses cursor read-register-recheck,
cancellable subscription waiters, and owner-scoped initialization without a
principal-to-facade cache. PID-reuse stale-lock handling remains deliberately
fail-closed pending a portable process-start identity contract. A six-call
`zhipu/glm51` follow-up pilot distinguishes the repaired prompt: treatment
starts three Actors for a fresh five-track request while the historical
baseline starts five; this diagnostic re-pilot does not replace the original
authorized Layer 2/3 result.

The same release closure makes Runtime Auto Mode a real permission
owner rather than a prompt/config preference: an auto session reuses one LLM or
rules guardrail across turns, executes guardrail -> permission bridge -> tool,
and persists a fallback to rules. Classifier model/timeout are durable session
settings and daemon capabilities. The surrounding permission boundary now
keeps `gitRoot` as a safety boundary, resolves relative operands from the
validated execution directory, avoids quoted-source false paths, emits bounded
credential-redacted JSON previews, and omits `exit_plan_mode` when no host
approval callback exists. The final REPL follow-up scopes queued prompts to the
session-root Actor, preserves original history timestamps, and closes the bare
resume picker cleanly: list startup stays lightweight, selecting a session
hands stdin to the REPL, and Esc immediately returns the invoking shell.

Recent completion notes:

`267`, `268`, and `269` shipped together in `v0.7.69`. The release provides the
bounded A2A 1.0 JSON-RPC/SSE client/server edge, no-code Agent management and
serving, exact Agent/Skill-script admission, three split integration files with
migration and last-known-good hot reload, plus the authoritative shared Coder
daemon with atomic observation, durable operations, transport-safe interaction,
run-scoped credential/Host Tool bridges, recovery facts, and owner fencing.
Their release evidence is historical and no source or publication gate remains.

`260` completed for `v0.7.68`: the thin experimental Memory Agent SDK,
zero-wait scoped recall, deliberate read-only `memory_recall`, trace-only
decision receipts, bounded Outcome Digests/review inbox, consult-before-write
promotion, and cache-safe policy-versioned provider integration are complete.
The fresh `f260-v0.7.68.2` 520-call panel passed every preregistered gate; the
earlier v1 99%-for-all panel remains diagnostic only.
Post-review hardening for Issue 152 additionally removes credential-bearing Git
remote identity, closes Windows/interpreter mutation-guard gaps, serializes
review/proposal/lifecycle persistence, and makes eval provenance/cache handling
fail-loud without changing the frozen prompt, tool schema, or policy bytes.
The bundled `kodax_manual` now routes memory-capability questions to a dedicated
F228/F260 topic, covers every built-in slash command through a two-way drift
test, and points SDK readers at the Runtime and experimental-memory contracts.
The schema-v2 manifest remains available, but Windows temporary-directory
cleanup reclaimed the earlier 520-cell raw/review artifacts during the final
full-suite validation; a renewed raw-evidence audit therefore requires an
explicitly authorized bounded rerun rather than reconstruction.

`261` shipped in `v0.7.67`: bare `-r`
opens a searchable keyboard-driven picker with the full selected ID; explicit
resume is ID-first, then exact-title with duplicate disambiguation; session listing supports exact
surface filtering and opaque cursor continuation across Embedded/Daemon SDK
forms; ACP handshake-only sessions remain provisional; and strict cleanup is
preview-first plus reversible archive.

`258` shipped in `v0.7.67`: protocol-neutral
host-injected executors, the policy-filtered catalog, durable task ledger,
Worker/Workflow routing, Embedded/Daemon parity, public in-process Daemon
factory bootstrap, and Reference Executor conformance are all implemented.

`253-257` shipped together in `v0.7.66`: the embedded Runtime contract, host
migration/control plane, local daemon transport, context-budget/tool-exposure
planner + portable bridge, Worker-hosted Runtime, and constructed-handler Worker
fault isolation. The release audit closed the bridge permission eval drift and
fixed GitHub binary archive sidecar omission before tagging.

`251`（Tool-Output Token Efficiency）在 `v0.7.61` 首次引入 body-only 命令过滤；2026-07-14 一条真实 review 记录显示自动摘要后发生 1 次 raw artifact 恢复读取及其额外 tool-result 循环，因此否定了“透明事后有损压缩默认开启即可直接视为端到端收益”的假设，但不据此虚构恢复率或 token 百分比。同一记录中的格式命令重跑有独立的 `%` 转义失败原因，不归因于压缩。当前源码已纠偏为完整采集、严格更短的契约等价无损规范化、下一次物理请求的批次单一 capacity owner，以及仅在完整批次确实放不下时使用 `KODAX_RESULT_INCOMPLETE` + 完整 artifact。旧 32KB / 600 行不再是 token policy，512KiB 仅是 Bash memory→spool 阈值；compiled/declarative 有损 filter 默认关闭。这里记录的历史 compaction 结论仅描述 `v0.7.61`：大型压缩触发策略已由 `FEATURE_272` / `v0.7.74` 的始终开启、百分比/绝对值取最小值方案取代；FEATURE_251 的工具结果与 microcompaction 结论继续有效。`252`（Workflow Quality Preflight）当前收窄为纯确定性合约 lint：启动前对未 await 的 workflow-command 真值判断、schema 顶层字段误用、静态 agent fanout 超 manifest/host 上限做硬失败；review/verifier/通用质量启发式刻意不作为模型可见告警发出。二者均为确定性代码，无 prompt 改动、无 LLM eval。`v0.7.61` 同时修复一处 workflow 启动崩溃：`typescript` 提升为 `@kodax-ai/agent` 运行时依赖（quality lint 在热路径使用 TS 编译器 API）。

> `249` shipped 2026-07-03 (Option A): widened `buildWorkflowToolHost`
> (`tool-execution-context.ts`) from `!== 'amaw'` to `!== 'amaw' && !== 'ama'`, so AMA
> and AMAW both host `run_workflow` — AMA activates it on an explicit natural-language
> request (tool available, LLM-native), AMAW additionally on complexity (the FEATURE_248
> `ORCHESTRATION DEFAULT` directive, which stays strictly amaw-only via the independent
> `amawOrchestrationAvailable` gate — verified structurally separate). SA unchanged
> (fails gate + `SA_SOLO_EXCLUDE_TOOLS`). No prompt change (run_workflow's own description
> is the request-driven surface). cap-048 CAP-TOOL-CTX-009/010 updated; FEATURE_248
> role-prompt boundary tests green unchanged. The AMA-turn token cost of the resident
> run_workflow description was found to be a broader gap (the deferred-tool mechanism is
> SA-path-only) → filed as `250`. See docs/features/v0.7.60.md §FEATURE_249.

> `248` narrowed-SHIP 2026-07-03: AMAW-gated, mode-level `ORCHESTRATION DEFAULT`
> standing directive in the Worker system prompt (mirrors the ultracode mechanism),
> leak-closed via a new optional `ManagedRolePromptContext.amawOrchestrationAvailable`
> field. Layer-1 green (role-prompt.test.ts, 28 tests). Eval history: the old
> tool-level lever (A run_workflow desc + B' dispatch nudge) was eval-falsified and
> reverted; the mode-level directive floored 0% on a mid-task real-session replay, but
> a deep multi-agent investigation found that fixture tested the WRONG moment (mid-task
> defection, not the turn-0 decision ultracode actually applies). The turn-0 eval
> (`workflow-activation-turn0.eval.ts`, 4 aliases) then showed a real lift on the same
> a2aDesign task (mid-task 0% -> turn-0 baseline 8% -> proposed 33%, +25%) with models
> causally citing the directive ("按照编排默认原则... 让多个 agent 交叉验证"). A follow-up
> flow-fix (PLAN-TIME COMMITMENT: front-load the orchestrate-vs-solo call to turn-0 +
> make plan items = the agents/stages) then added a causally-confirmed increment on top
> of the ambient directive (turn-0 3-variant: +8~+17% on 3/4 shapes, zero regression;
> pulls review off the floor) and was merged into `orchestrationDefault`. Shipped with
> acceptance NARROWED to task-inception activation; mid-task re-architecture is a
> documented non-goal. Absolute activation is model-ceiling-limited on current
> coding-plan aliases. See docs/features/v0.7.59.md §6/§6.1.

---

## 计划中的 Feature

| ID | Title | Category | Priority | Planned | Design |
|---|---|---|---|---|---|
| `336` | Rewind with Workspace File Checkpoints and Safe Rollback | Enhancement / Session + Host Protocol + REPL | High | `v1.0.0` | [v0.8.0](features/v0.8.0.md#feature_336-rewind-with-workspace-file-checkpoints-and-safe-rollback) and [Addition](#2026-12-07-feature_336-addition) — promoted to `v1.0.0` (2026-12-24, from `v0.8.1`); tool-level file checkpointing behind `WorkspaceCheckpointBackend`, preview, conflict guard, transactional compensation, and `pre-rewind` undo (R01–R06) |
| `278` | Durable AskUser History Projection + Compact SDK/REPL Visualization (v2) | Enhancement / SDK + Session UX | High | `v1.0.1` | [v0.8.10](features/v0.8.10.md#feature_278-durable-askuser-history-projection--compact-sdkrepl-visualization) — rescheduled to `v1.0.1` (2026-12-24, from `v0.8.2`); rewritten on Host protocol v2 `SessionView` + TUI v2 (`324`/`333`) |
| `282` | Bounded Active Query Recovery + Durable Physical-Capacity Emergency Compaction | Core / Context Management + Reliability | Critical | `v1.0.1` | [v0.8.10](features/v0.8.10.md#feature_282-bounded-active-query-recovery--durable-physical-capacity-emergency-compaction) — moved to `v1.0.1` (2026-12-24, from `v0.8.2`); re-baselined on `v0.7.97` bounded compaction tail, prompt-cache prefix preservation, and v2 Host notices |
| `285` | Capability-Aware Auto Classifier Model Selection | Enhancement / LLM Provider + Auto Permission Reliability | High | `v1.0.1` | [v0.8.10](features/v0.8.10.md#feature_285-capability-aware-auto-classifier-model-selection) — moved to `v1.0.1` (2026-12-24, from `v0.8.2`); re-baselined on `provider-capabilities.json`, `332` review facts, and forwarding `autoMode.classifierModel` into v2 Session defaults |
| `300` | Git Execution Consolidation with Shared macOS Preflight & TCC Popup Audit | Refactor | Medium | `v1.0.2` | [v0.7.99](features/v0.7.99.md#feature_300-git-execution-consolidation-with-shared-macos-preflight) — moved to `v1.0.2` (2026-12-24, from `v0.8.5`); includes investigating macOS user-home subdirectory TCC permission popups |
| `280` | Lightweight Built-In Tool Schema Compression & LSP Consolidation | Internal / LLM Cost + Tool Reliability | Medium | `v1.0.3` | [v0.8.11](features/v0.8.11.md#feature_280-cache-stable-prompt-and-tool-surface-optimization) — rescoped & moved to `v1.0.3` (2026-12-24, from `v0.8.6`); drops superseded prompt/cache/deferral work (done in `v0.7.97`, `311`, `316`, `330`, `334`), keeping compacting remaining large built-in schemas + LSP 9→3 consolidation |
| `283` | Local Hybrid Session History Retrieval + Builtin Adaptive LLM Rerank | Enhancement / Session Retrieval + LLM | Medium | `v1.1.0` | [v0.8.10](features/v0.8.10.md#feature_283-local-hybrid-session-history-retrieval--builtin-adaptive-llm-rerank) — promoted to `v1.1.0` (2026-12-24, from `v0.8.7`); re-baselined on `312` stable history IDs and current `toolMode: 'script'` / `direct` dispatch |
| `287` | Virtual Provider Composition (Advisor & MoA Modes, absorbs `105`) | Enhancement / LLM Provider + Test-Time Scaling | High | `v1.2.0` | [v0.8.13](features/v0.8.13.md#feature_287-advisor-mode-virtual-provider) — merged with `FEATURE_105` and promoted to `v1.2.0` (2026-12-24, from `v0.8.8`); re-baselined for Host v2 `credential` leases, `provider.list`/`provider.verify` expansion, and distinct from `335` L2 `spawn_agent(model_hint: "deep")` |
| `315` | AG-UI Adapter for the v2 Host | SDK / Host Protocol | Medium | `v1.3.0` | [Addition](#2026-11-23-feature_315-addition) — promoted to `v1.3.0` (2026-12-24, from `v0.8.25`) |
| `279` | ~~Same-Runtime Root Task Messaging + Durable Safe-Boundary Inbox~~ | Enhancement / Runtime + Agent Collaboration | High | Absorbed | [v0.8.10](features/v0.8.10.md#feature_279-same-runtime-root-task-messaging--durable-safe-boundary-inbox) — absorbed into FEATURE_323 as its cross-Session phase (2026-12-02) |
| `225` | ~~REPL Dead / Legacy Code Cleanup~~ | Internal / Refactor + Tech Debt | Medium | Absorbed | [v0.8.25](features/v0.8.25.md) — absorbed into `333` (dead TUI components) and `322` (REPL/Host package split) (2026-12-10) |
| `093` | ~~Coding and REPL Internal Circular Dependency Decoupling~~ | Internal | Medium | Absorbed | [v0.9.5](features/v0.9.5.md#feature_093-coding-and-repl-internal-circular-dependency-decoupling) — remaining 1 REPL command cycle absorbed into `FEATURE_322` (`v0.8.0`, 2026-12-10) |
| `105` | ~~Mixture-of-Agents Virtual Provider (MoA mode)~~ | Core / LLM Provider + Test-Time Scaling | High | Absorbed | [v0.8.20](features/v0.8.20.md#feature_105-mixture-of-agents-virtual-provider) — merged into `FEATURE_287` (`v1.2.0`, 2026-12-10 / rescheduled 2026-12-24) |
| `288` | ~~CLI-Space Daemon Profile Alignment~~ | Enhancement / Runtime + Multi-Client UX | High | Cancelled | [v0.8.14](features/v0.8.14.md#feature_288-cli-space-daemon-profile-alignment) — superseded by `v0.7.97-beta.6` one-Host-per-`KODAX_HOME` (`profile` removed) (2026-12-10) |
| `265` | ~~Work Fast Path + Coding Assurance Budget~~ | Core / Performance + Agent Quality | High | Cancelled | [v0.8.15](features/v0.8.15.md#feature_265-work-fast-path--coding-assurance-budget) — superseded by `330`/`334`/`335`, Verifier retirement, and Learning Center deletion (2026-12-10) |
| `030` | ~~Multi-Surface Delivery~~ | Enhancement | High | Cancelled | [v0.9.5](features/v0.9.5.md#feature_030-multi-surface-delivery) — superseded by Host protocol v2, Browser SDK, stdio Host (`321`), ACP, and A2A (2026-12-10) |
| `007` | ~~Theme System Consolidation~~ | Enhancement | Medium | Cancelled | [v0.9.5](features/v0.9.5.md#feature_007-theme-system-consolidation) — cancelled in 2026-12-10 roadmap review (`333` owns TUI v2 semantic colour roles) |
| `113` | ~~TodoList JSON / CLI Surface~~ | Enhancement | Medium | Cancelled | [v0.9.7](features/v0.9.7.md#feature_113-todolist-json--cli-surface) — cancelled in 2026-12-10 roadmap review (v2 Host `SessionView` already streams todos) |
| `139` | ~~NotebookEdit Tool~~ | Enhancement / Tool | Low | Cancelled | [v0.9.25](features/v0.9.25.md#feature_139-notebookedit-tool--jupyter-cell-level-crud) — cancelled in 2026-12-10 roadmap review (defer to extension if demanded) |

---

## 2027-01-01 FEATURE_347 Addition

- Status: Completed on 2027-01-01 for unreleased `v0.8.0` (`E01`–`E05` + dual-axis `code-review` fixes: `d8a16ddde..dbbe0ffc6`; zero Host protocol revision bump; amends ADR-112). Design block:
  [v0.8.0](features/v0.8.0.md#feature_347-embedded-host-context-streamlining-unified-run-start-ephemeral-projection--budget-wrap-up-hardening);
  In-flight design record: [embedded-host-context-streamlining-2027-01-01.md](designs/embedded-host-context-streamlining-2027-01-01.md).
- Source: KBot `0.8.0-alpha.6` (`aac5fbbdd`) multi-experiment SDK audit (1,339 main requests across desktop/GUI/office tasks) + two-round `/council` verification (4 Round-1 auditors + 2 Round-2 cross-examiners).
- Goal:
  - **Prompt boundary hygiene & empty-catalog `skill` hiding (`E01`)**: remove `'skill'` from `REPO_INTELLIGENCE_SECTION_TOOL_NAMES`, eliminate the `95182e453` duplicate `settle live` termination sentence (`worker.omit.actor-termination`), capability-gate `buildWorkerReviewFanoutContract` (`REVIEW BREADTH:`) on local workspace/repo/diff tools, cleanly split `Workspace discipline` (`write` parent-dir rule bound to `write`, host shell safety bound to `bash`, scratch-file style tagged `guidance`), omit `skill` tool schema when model-visible skill catalog is empty, and amend ADR-112 to tag generic `REVIEW SCOPE:` (when no repo/diff/LSP tool is present) as `guidance`.
  - **Unified Run-start `prompt.ephemeral` projection + structural fencing + header deduplication (`E02`, `E03`)**: unify standalone text-only `prompt.ephemeral` onto `projectRunStartEphemeralBlocks` (matching rev-12 image-bearing entries with iter-1 cache breakpoint guard, `containsEphemeralContext: true`, and ACP CLI-bridge suffix fallback), share one full anti-spoofing trust header per ephemeral group and per `Managed Run Context` envelope for `prompt.context` references, add deterministic structural tag fencing + `image.name` newline/`]` hygiene (fixing OpenAI Chat single-`\n` fusion and cross-entry heading spoofing), and include `runEphemeralBlocks` in `payloadBytes` / `emitContextBudgetSnapshot` / `beginPromptCacheDiagnostic`.
  - **Budget wrap-up & SDK surface fixes (`E04`)**: fix `budget.maxProviderAttempts` (`singleAttempt: true`) disabling `tool_choice: 'none'` 400 fallback during `wrapUpOnLastIter: true` (while preserving reasoning-rejection isolation), align `ClientSessionPolicy.prompt` type with Host runtime rejection of `ephemeral`, and update `public_docs/sdk/` (`host-platform.md`, `host-protocol-spec.md`, `host-protocol-reference.md`) & `docs/CLIENT_CONTRACT.md`.
  - **Single-source `SKILL_CATALOG_INSTRUCTIONS` streamlining (`E05`, `S-Lite`)**: relocate P6 (`Active skill invocation`, 226c) into `formatFullSkillSection` (covering both `role-prompt` and `reasoning-plan-entry`), condense `@kodax-ai/agent`'s `SKILL_CATALOG_INSTRUCTIONS` to 503 chars (-58.5%, leaving `tool.skill.*` untouched), and validate via blind L2 eval (`benchmark/skill-catalog-slite.eval.ts`, 6 models / 4 families, 96 calls, 48/48 vs 48/48 core invariant parity per `EVAL_GUIDELINES.md`) before locking the updated SHA-256.

## 2027-01-01 FEATURE_346 Addition

- Status: Completed on 2027-01-01 for unreleased `v0.8.0` (`H01`–`H06` + 3 rounds of `/interrogate` hardening, dual-axis reviews, and `/deslop`: `bc18e8ced..dd58a9384` fast-forward merged into `KodaX-next-dev`; zero Host protocol revision bump). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_346-interrupted-tool-call-honesty--crash-safe-recovery-arxiv261246686);
  In-flight design record: [interrupted-tool-call-honesty-2027-01-01.md](designs/interrupted-tool-call-honesty-2027-01-01.md);
  Architectural invariants: [ADR-115](ADR.md#adr-115-tell-only-what-you-know--interrupted-tool-call-honesty-retaining-orphans-and-decoupled-turn-cancellation).
- Source: Codebase audit against [arXiv:2612.46686](https://arxiv.org/pdf/2612.46686) (*Tell Only What You Know*) via multi-perspective `/council` and 3-way blind `/arena` (Failure-First Determinism base + 7 surgical grafts across all 5 workspaces).
- Goal:
  - Enforce the Recording Invariant (`1A`): retain valid-id orphaned `tool_use` blocks in `history-cleanup.ts` and pair them with honest unknown-outcome `tool_result`s (`may still be running`, `wait or stop before retrying`), fix cross-turn reused-ID scanning, guard `session-snapshot.ts` against synthetic downgrades, preserve linear Script visual witnesses in `storage.ts`, and prevent `interrupted-run-recovery.ts` from suppressing richer `uiHistory` results.
  - Eliminate misleading interruptions (`2A` + `EDIT_INT` + `PAR_INT` + remote MCP/A2A + 0ms WAL): tiered cancel grace (`bash` 3000ms vs default 750ms) with honest `outcomeUnknown` expiry, `stopTurn?: true` control-flow decoupling (stopping `run-substrate` `iter+1` leaks while preserving CAP-010), LSP `AbortSignal` propagation without aborting shared cold spawns, DLP-safe fail-closed `tool:after` honesty, `Promise.allSettled` parallel sibling preservation & no rollback on `toolResultBatchTransform` error, MCP per-request HTTP/SSE abort with `pre_send`/`in_flight` distinction, post-abort A2A partial artifact persistence, `event-wrapper` abort-state fix, cursor-paginated `execution-facts` WAL union closing the 500ms crash window, compaction unknown-outcome preservation, and daemon-safe POSIX `SIGHUP` handling.

## 2026-12-19 FEATURE_345 Addition

- Status: Completed on 2026-12-19 for unreleased `v0.8.0`, Host protocol v2 revision 10 (`T01`–`T04` + dual-axis review fix `8ba15de7a` + post-review fix `34e5934a1`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_345-capability-gated-agent-prompt-surface--ephemeral-per-run-reference-context-protocol-v2-rev-10);
  Design record retired to Git history (`docs/designs/capability-gated-agent-prompt-and-ephemeral-context-2026-12-19.md`; decisions in ADR-112).
- Source: Lightweight / real-time `workMode: 'agent'` embedder audit — closing capability-gating leaks on minimal custom-tool sessions and adding a universal, non-persisted per-Run reference channel without adding a third `workMode` or downstream-specific concepts.
- Goal:
  - Phase 1: gate coding/workspace/shell/subagent prompt fragments and startup `git-context`/`project-snapshot` probing strictly by executable tool capability while preserving `Provider`/`Model` identity facts, `MANAGED RUN CONTEXT TRUST:`, `AGENTS.md` (`projectRoot`-scoped) rules, and non-readonly Host/MCP tool permission authority.
  - Phase 2: extend `input.submit` (`kodax/2` rev 10) with `prompt.ephemeral` (reference-only, ≤ 16 entries / ≤ 16,000 chars independent cap, rejected on `SessionPolicy`) routed through the existing `ephemeralSuffix` pipeline so high-frequency transient snapshots stay out of canonical history and preserve strictly append-only Prefix KV Cache.
- Architecture:
  - Shared tool-capability sets in `@kodax-ai/coding` drive `renderRepoIntelligenceTools`, `role-prompt.ts` (`workspaceSection`, `sharedWorkerDiscipline`, `sharedClosingRule`), `renderTermination`, 3-branch `withEffectivePermissionContext(system, context, tools?)`, and `capability-sections.ts` `hasLocalWorkspaceTools(options)`.
  - `HOST_PROTOCOL_REVISION` `9 -> 10`: `SessionPolicy.prompt` stays `PromptSpec` (rejecting `ephemeral`), `input.submit` uses `RunPromptSpec` (trusted, no batching, no `steer`, stripped on `run.recover`, excluded from `managedContextRetention` and child Agents, fail-fast when `!provider.supportsEphemeralSuffix()`). Explicit cold-start cache pre-warming RPCs and Session-level `cacheWarming` overrides are explicitly rejected/deferred.

## 2026-12-16 FEATURE_344 Addition

- Status: Completed on 2026-12-16 for unreleased `v0.8.0`, Host protocol v2 revision 9 (`S01`–`S04` + review fix `a5255f38a` + closure fix `fe739a75e`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_344-exact-runtime-skill-resolution--conditional-managed-admission-protocol-v2-rev-9);
  Design record retired to Git history (`docs/designs/exact-skill-capability-resolution-2026-12-16.md`; contract in `CLIENT_CONTRACT.md` and `public_docs/sdk/host-protocol-spec.md`).
- Source: Host-agnostic runtime capability addressing handoff — ensuring any headless or UI client can stably reference an installed Skill, verify provenance and revision without side effects, and atomically admit the exact verified implementation without slash parsing, shadowing hijack, or silent chat fallback.
- Goal: close the TOCTOU, provenance, shadowing, and parameter-re-expansion gaps in `kodax/2` Skill invocation with minimal, one-way-dependency primitives (`skill.resolve` + conditional `input.submit({ skill })`), while preserving KodaX `v0.7.94` Skill visibility/eligibility semantics, dynamic commands, REPL/Workflow/SDK flows, legacy extensions, and historical checkpoints.
- Architecture:
  - Channel-stratified provenance (`builtin`, `extension` with optional stable module `id` (`providerId`) and monotonic `registrationGeneration` passed per Host into discovery with same-extension path deduplication, and `local_unverified` for `user`/`project`/`session`); `verified` strictly attests Host-observed registration origin (not cryptographic publisher signing); missing/invalid/reserved `id` degrades gracefully with diagnostics and stripped `providerId` without breaking legacy extension loading; self-declared `SKILL.md` frontmatter never confers verified status.
  - Full candidate retention in `SkillRegistry` so exact `(origin, provider?, key)` resolution bypasses name-shadowing (while legacy name-based lookup preserves `project > user > plugin > builtin`); duplicate same-origin/provider matches fail closed as `ambiguous`.
  - Preserves `v0.7.94` contract: enabled Skills remain explicitly invocable (`user-invocable` remains menu-visibility/compatibility metadata reported as `menuVisible`, preserving the hidden explicit-only `user-invocable: false + disable-model-invocation: true` mode); explicit restrictions remain governed by `session.policy.skills` and principal authorization.
  - Length-prefixed unambiguous shared `computeSkillRevision()` (reusing `runtime-agent-binding.ts` `skillRevision()` over `SKILL.md` + 5 bundled directories) applied only to exact-invocation paths and exact Run recovery (zero extra full-directory hashing on normal discovery/calls and zero invalidation of legacy checkpoints); single-pass template-span parsing with literal argument callbacks in `skill-resolver.ts` (preserving author-declared dynamic commands such as `` !`echo $ARGUMENTS` `` while preventing user-argument injection); short-lived memory-only Host `evidence` bound to `(hostId, sessionId, principalId, subject, target, canonicalSkillRoot, revision, registrationGeneration?)`; pinned Skill snapshot forwarded into `applyExplicitSkillInvocationPolicy` and reused managed script snapshots (ordinary `read`/`bash` live-filesystem boundary explicitly stated).
  - `HOST_PROTOCOL_REVISION` `8 -> 9`: read-only `skill.resolve` (6 deterministic states, no dead `unverified` or `invocation_not_allowed` states) + optional structured `skill: { target, evidence }` on `input.submit` (pure-data `text`, idle-session immediate admission, existing durable Run receipt idempotency with `input.get` as canonical resource-free recovery, fail-closed on rev ≤ 8 Hosts via `z.strictObject`).

## 2026-12-14 FEATURE_343 Addition

- Status: Completed on 2026-12-14 for unreleased `v0.8.0`, Host protocol v2 revision 8 (`C01`–`C02`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_343-language-neutral-host-protocol-contract--cross-language-conformance-fixtures).
- Source: Cross-language desktop embedder audit (pure-Rust `kodax-3d-studio` integration + multi-subagent architectural cross-review).
- Goal: promote `kodax/2` from TypeScript-only SDK knowledge to a published, drift-tested, language-neutral wire contract with executable cross-language conformance fixtures so Rust, Swift, Go, C++, and Python hosts can implement thin clients reliably without maintaining duplicate official SDKs prematurely.
- Architecture:
  - Single-source `host-protocol.contract.json` capturing envelope rules, protocol limits, all `methods`, all 6 server→client notifications (`view.patch`, `view.reset`, `view.closed`, `lease.request`, `lease.cancel`, `host.draining`), `ViewOp`, closed `errorCodes`, `closeCodes`, role/plane matrix, and explicit client semantics (`outputObjectsOpenForClients: true`, `textOffsetsEncoding: "utf16"`, `noResendCommands`, `endsClientCommands`).
  - Executable `host-protocol.conformance.json` golden fixtures (`codec`, `viewSync` including CJK + surrogate-pair emoji UTF-16 `textTotal` assertions, `closeCodes`, and rev 8 `wireSamples`) validated by Vitest against KodaX itself and directly runnable by non-TS clients.
  - Concise normative behavioral spec (`public_docs/sdk/host-protocol-spec.md`) + distribution via npm `exports` and platform-independent GitHub Release assets.

## 2026-12-14 FEATURE_342 Addition

- Status: Completed on 2026-12-14 for unreleased `v0.8.0`, Host protocol v2 revision 8 (`M01`–`M03`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_342-multimodal-host-tool-results-blobid--media-pinning--visual-retention-protocol-v2-rev-8).
- Source: Completes the cross-process `host_tool` multimodal return deferred in [FEATURE_325](#2026-12-04-feature_325-addition), motivated by non-Node visual desktop embedders (`kodax-3d-studio`) lending scene/preview tools over `kodax/2`.
- Goal: let cross-process `host_tool` leases return multimodal content blocks (`text` + `image` via `blobId` + optional `retention` slot) with full `.media` auto-pinning, `VisualObservation` rolling retention folding, `visual_inspect` lookback, `ViewItem` attachments, and `script_exec` parity — without 1 MiB JSON bloat or local-path coupling.
- Architecture:
  - `HOST_PROTOCOL_REVISION` `7 -> 8`: `HostToolResult.content` expands to `string | HostToolContentBlock[]` (up to 32 blocks / 8 images; rev 7 `string` remains 100% compatible).
  - Split two-stage validation: sub-ms contract checks in `host-rpc.ts` before settling `PendingHostTool` (authoritative `pending.sessionId` ownership via `peekPendingHostTool`, committed blob existence, allowed image MIME, `<= 10 MiB` size cap), followed by `validateImageBytesInRun` + `.media` pinning (for BOTH slotted and unslotted images, preventing 24h `blob.sweep()` data loss) inside `executeRunScopedTool` BEFORE `renderCapabilityToolResult` (fixing `script_exec` `faithfulProjection` parity and avoiding Photon Worker timeout races).

## 2026-12-14 FEATURE_341 Addition

- Status: Completed on 2026-12-14 for unreleased `v0.8.0`, Host protocol v2 (`B01`–`B03`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_341-shared-host-stdio-bridge-kodax-host-connect---stdio).
- Source: Cross-language desktop embedder audit (pure-Rust `kodax-3d-studio` embedding KodaX without Node/TS build coupling while reusing the user's shared `~/.kodax` credentials/providers/skills).
- Goal: provide a thin stdio bridge (`kodax host connect --stdio`) that gives non-Node clients the exact same auth-free NDJSON `kodax/2` stdio handshake as `kodax host serve --stdio`, while transparently ensuring, safely upgrading, authenticating to, and forwarding frames with the user's shared local KodaX Host without exposing `daemon.token` or stopping the shared Host on disconnect.
- Architecture:
  - Extract `ensureLocalHostEndpoint` from `launchLocalHost` + `connectRuntimeDaemonSocket` (no dummy logical client, no TOCTOU rotation gap).
  - Pure stream bridge `bridgeHostStdio`: buffers pre-ready stdin, refuses client-supplied `auth`, injects `auth: { scheme: 'ipc', token }` into `initialize` (staying in `'handshaking'` until upstream returns JSON-RPC `success` for retry safety), drops `token` and enters zero-parse `'passthrough'`, never auto-reconnects or sends `host.stop` on stdin EOF, and documents Windows Job Object (`SILENT_BREAKAWAY_OK` / no Job) and multi-window `(instanceId, instanceSecret)` isolation rules.

## 2026-12-11 FEATURE_340 Addition

- Status: Completed on 2026-12-12 for unreleased `v0.8.0`, Host protocol v2 revision 7 (`A01`–`A07`). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_340-first-class-acp-server-capabilities-session-persistence-and-multi-host-integration).
- Source: KBot multi-engine / Orca (`C:\Works\PubProj\orca`) ACP benchmark audit + KodaX ACP/Host v2 multi-subagent architectural cross-review.
- Goal: make `kodax acp serve` a first-class ACP agent for Orca, Zed, JetBrains, and KBot multi-engine/subprocess mode without bloating Host v2 or polluting project Git repositories / shared Host global state.
- Architecture:
  - **Minimal Host v2 rev 7 seams + core root-cause fixes (`A01`)**: `pendingDraftMcp` deferred persistence for `draft: true` sessions (zero orphan `session-mcp/*.json`), local-only `session.mcpServers.update` (busy `conflict`, canonical-JSON no-op, upsert/remove), local-only `LocalSettings.skillDirs` backed by session-scoped `SkillRegistry` (respecting `SessionPolicy.skills`, `enforceSkillBoundary()`, and read-only boundary), `Skill.userInvocable` in `skill.list`, `PromptSpec` text cap raised `8,000 -> 32,000`, and root-cause `credential_unavailable` classification in `assertProviderConfigured()` & `run-failure.ts` (`OAuthCredentialError`).
  - **P0 ACP durability & error semantics (`A02`, `A03`)**: immediate `draft: true` stable `sessionId`, `loadSession` (`history.read` + `item.read` bounded replay, `-32002` on missing/evicted empty draft), `unstable_resumeSession` (`mcpServers: undefined` preserves existing, `[]` clears), `mcpCapabilities: { http: true, sse: true }`, and strict JSON-RPC `RequestError` (`-32000` auth-only excluding 403, `-32002`, `-32602`, `-32603` with `data.details`) + direct `run.outcome` `StopReason` mapping.
  - **P1/P2 capabilities (`A04`–`A07`)**: zero-new-RPC `configOptions` (`mode`/`model`/`thought_level`) + legacy `models` + `setSessionConfigOption` (with `thought_level` auto-revalidation on model switch) + `unstable_listSessions`; `_meta.kodax.systemPrompt.append` + `--append-system-prompt-file` + repeatable `--skill-dir` with explicit reopen lifecycle; `promptCapabilities.image: true` via `blob.begin`, `blob.write` and `blob.commit`, `/compact [instructions]` via `session.compact`, and restrained `available_commands_update` (`compact` + `userInvocable` `skill:<name>` with `_meta`).
  - **Tickets**: `A01`–`A07` (DAG: `A01 -> (A02 || A03)`, `A02 -> (A04 || A05)`, `(A02, A03, A05) -> A06 -> A07`).

## 2026-12-09 FEATURE_339 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-09, unreleased for `v0.8.0`, rides Host protocol v2 revision 7; `S01`–`S03` + dual-axis code-review fixes complete). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_339-script-cell-guest-only-deadline-and-session-scoped-foreground-bash-timeout-ceiling);
  decision record: [ADR-109](ADR.md#adr-109-script-cell-guest-only-deadline-and-session-scoped-foreground-bash-timeout-ceiling);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_339](test-guides/v0.8.0_TEST_GUIDE.md#feature_339-v080-test-guide--script-cell-guest-only-deadline-and-session-scoped-foreground-bash-timeout-ceiling).
- Source: KBot production report under `allowBackgroundShell: false` + `toolMode: 'script'` on long-running foreground commands (>60s / >300s), plus KodaX systemic audit of `mcp_call`, ADR-107 `HostTool.timeoutMs`, and QuickJS worker wall-clock interruption.
- Goal: preserve tool-timeout parity across `direct` and `script` modes without weakening guest infinite-loop guards or Turn-1 prompt/cache efficiency, and provide a session-governed foreground `bash` timeout ceiling for hosts that disable background shells.
- Architecture:
  - **Guest-only cell deadline + QuickJS active-slice interrupt**: `createCellDeadline` ref-count-pauses once a leaf passes `admit()` until `invoke` settles (sharing the `awaitPerson` pause primitive), while `worker.ts` switches `setInterruptHandler` from wall-clock elapsed time to accumulated guest active-slice execution time. Admitted `bash`, `mcp_call`, and `HostTool.timeoutMs` run under their own timeout while guest infinite loops (including concurrent with an in-flight slow host call) still interrupt within `limits.timeoutMs`, and external `AbortSignal` / `script_wait(cancel: true)` / `budget.maxDurationMs` still abort immediately.
  - **Monotonic `SessionPolicy.maxBashTimeoutSeconds`**: optional integer `1..3600` (omitted defaults to `KODAX_HARD_TIMEOUT = 300`), propagated monotonically across `Host ⊇ Session ⊇ Run / Child Actor`, `session.fork`, and generation recovery; omitted from `session.settings` and `tool.bash.input_schema` (zero Turn-1 cache/schema delta); enforces `min(maxTimeout, userTimeout ?? KODAX_DEFAULT_TIMEOUT)` even when `maxTimeout < 60`.
  - **Tickets**: `S01`–`S03` (frontier: `S01`, `S02`; DAG: `(S01 ∥ S02) → S03`).

## 2026-12-09 FEATURE_338 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-09, unreleased for `v0.8.0`, zero Host protocol revision bump; `MV01`–`MV05` + dual-axis code-review fixes complete). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_338-native-video-input-for-multimodal-providers);
  decision record: [ADR-108](ADR.md#adr-108-path-referenced-native-video-input-four-protocol-wire-hoisting-and-multi-turn-video-budgets);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_338](test-guides/v0.8.0_TEST_GUIDE.md#feature_338-v080-test-guide--native-video-input-for-multimodal-providers).
- Goal: enable native video input for multimodal custom providers (e.g., self-hosted `Qwen/Qwen4-35B-A3B` via vLLM / SGLang / llama.cpp) and empirically verified built-in/cloud video routes without bloating Session JSONL, hitting the 8 MiB Host daemon IPC frame limit, or regressing non-video models and `FEATURE_320` FFmpeg frame sampling.
- Architecture:
  - **Path-referenced `KodaXVideoBlock` & lazy safe serialization (`@kodax-ai/llm`)**: store file paths only in canonical messages; before encoding, run `stat()` size guard (default 20 MiB, configurable via `maxVideoBytes`) and 4 KiB magic-byte container sniffing (strictly excluding `.ts`/`.mts`/`.cts` TypeScript files from `video/mp2t` misclassification). Custom providers opt in via `videoInput: true` (provider- or model-level, keyless-query consistent).
  - **Four verified wire protocols + tool-result hoisting**: OpenAI Chat Completions (`video_url` Base64 Data URL), Anthropic-compat (`type: "video"` Base64, restricted to 2026-12-09 live-verified domestic routes `kimi-code`/`zhipu-coding`/`minimax-coding`/`qwen-token-plan` and explicit custom opt-ins; official `anthropic` Claude stays fail-closed), Google Native (`inlineData`), and AWS Bedrock Converse (`video` block). OpenAI Responses / Mistral / Pi Messages fail-closed to text placeholders. Tool-result video items are hoisted out of `tool_result` into the trailing `user` content region across all protocols.
  - **Multi-turn context & resilience protection (`@kodax-ai/agent` + `@kodax-ai/coding`)**: byte-based video token estimation (`max(1500, ceil(rawBytes / 375))`), cache-safe hysteresis rolling video eviction (`> 30 MiB` or `> 2` clips → latest `1` clip / `≤ 20 MiB`, clearing subsequent `nativeHistory`), `microcompaction` pruning of aged video tool results, and `text-recovery` `400/413/422` auto-omission for unaccepted videos.
  - **Dual entry + REPL `@path` (`@kodax-ai/coding` + `@kodax-ai/repl`)**: open both user attachments (`inputArtifacts` / REPL `@demo.mp4`) and `read` tool video branch (with ADR-091/FEATURE_328 path guard and clear fallback guidance to `FEATURE_320` `artifact_capture` for oversized/unsupported routes). `video_analyze` auxiliary-model side-query tool and cloud Files API uploads remain out of scope for future follow-ups.
  - **Tickets**: `MV01`–`MV05` (frontier: `MV01`; DAG: `MV01 → (MV02 ∥ MV03) → MV04 → MV05`).

## 2026-12-08 FEATURE_337 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-08, unreleased for `v0.8.0`, Host protocol v2 revision 7, shared with `FEATURE_336`; K01–K06 + dual-axis code-review fixes complete). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_337-host-v2-subagent-identity-long-running-host-tool-cancellation-run-budgets-and-web-fetch-policy-hardening);
  decision record: [ADR-107](ADR.md#adr-107-host-v2-subagent-identity-host-tool-cancellation-run-budgets-and-web-fetch-policy-hardening);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_337](test-guides/v0.8.0_TEST_GUIDE.md#feature_337-v080-test-guide--host-v2-subagent-identity-long-running-host-tool-cancellation-run-budgets-and-web-fetch-policy-hardening).
- Source: KBot Host v2 subagent & long-running `host_tool` evaluation feedback on `v0.7.97` (rev 6).
- Goal: close subagent observability/mode/capability gaps and add three universal Host v2 primitives with zero performance regression, zero coding-intelligence drift, and zero breaking changes to existing read-only or local-network workflows.
- Architecture:
  - **Subagent identity, mode & capability alignment**: add optional `actorPath` / `actorTurnId` to `tool:before`, `tool:after`, and `path:read` (including `script_exec`); decouple `resolveWorkMode` from `resolveToolMode` so ordinary child actors inherit parent `workMode` while staying on lightweight `direct` mode; align `forkTurns` docs with per-actor `followup` history semantics; enforce `capabilities.filesystem: 'none'` exclusion of `reads-fs`/`mutates-fs`/`mutates-shell` while keeping `filesystem: 'read'` (`read`/`glob`/`grep` + verification `bash`) intact and documenting explicit zero-shell boundaries (`SessionPolicy.tools`, `capabilities.tools`, `tool:before({ actorPath })`).
  - **Long-running `host_tool` lifecycle (rev 7)**: add per-tool optional `HostTool.timeoutMs` (`1_000`–`3_600_000`), add Host → Client `lease.cancel` notification (`run_stopped` | `timeout` | `lease_revoked`), wire `executeCapability` abort propagation in the reverse bridge, and pass `{ signal }` as the 2nd argument to `KodaXHostClient.answerToolCalls`.
  - **Run budgets (rev 7)**: extend `RunBudget` (`SessionPolicy.budget` and `input.submit.budget`, lower holds) with `maxTokens` (cumulative Run + child usage; outcome `status: 'interrupted'`, `code: 'token_limit'`) and `wrapUpOnLastIter` (disables tools on the final `maxIter` turn after at least one tool turn to produce a synthesis `finalText` with `status: 'completed'`, `code: 'iteration_limit_wrapped_up'`; no-op for `maxIter: 1`).
  - **`web_fetch` hardening (rev 7)**: reject credential-bearing URLs by default in `guardedHttpGet`; add monotonic `SessionPolicy.allowPrivateNetwork?: boolean` (defaults to `true` for localhost/intranet compatibility; `false` blocks direct private/loopback targets from hop 0 without breaking local HTTP proxies via `directSockets`).
  - **Tickets**: `K01`–`K06` (frontier: `K01`, `K02`, `K03`; `K03 → (K04 ∥ K05)`; `K06` contract/ADR/test-guide closure).

## 2026-12-07 FEATURE_336 Addition

- Status: **Promoted to `v1.0.0`** (owner decision 2026-12-24; previously rescheduled to `v0.8.1` on 2026-12-10, originally Planned for `v0.8.0`). Spec:
  [v0.8.0](features/v0.8.0.md#feature_336-rewind-with-workspace-file-checkpoints-and-safe-rollback).
- Goal: extend session rewind from conversation-only rollback to safe workspace code restoration (`both` | `conversation` | `workspace`) with preview, external-edit conflict detection, multi-file transactional compensation, `pre-rewind` undo, and honest reporting of untracked shell/external side effects.
- Architecture:
  - Tool-level file checkpoint engine (`WorkspaceCheckpointBackend`, reserving a clean seam for a future Shadow Git backend) captures pre-image / post-image blobs and a per-turn write ledger at KodaX's unified text mutation choke point (`write`, `edit`, `multi_edit`, `insert_after_anchor`, `undo`, covering main agent, child agents, and `script_exec`) under `<configHome>/checkpoints/`, independent of compaction and strictly confined by ADR-091 path/state boundaries.
  - Host protocol v2 revision 7 adds read-only `session.rewind.preview`, extends `session.rewind` with optional `scope` (defaults to `conversation` for backward compatibility) and `conflictPolicy` (`abort` default | `skip_modified` | `force`) plus requestId idempotency for workspace mutations, and adds `session.rewind.undo` backed by automatic `pre-rewind` snapshots.
  - `workspace`-only rewind appends a model-visible rewind notice to the active branch so subsequent turns do not hallucinate reverted code; REPL `/rewind` and TUI v2 transcript `r` shortcut present preview diff stats, scope selection, untracked `bash` warnings, and conflict resolution.

## 2026-12-07 FEATURE_335 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-07, unreleased for `v0.8.0`, zero protocol revision bump; T01–T08 + dual-axis code-review fixes complete). Spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_335-cross-scene-taste-elevation);
  decision record: [ADR-106](ADR.md#adr-106-cross-scene-taste-elevation-l0-kernel-l1-fact-first-ephemeral-reflection-visual-dual-skill-split-and-l2-deep-review);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_335](test-guides/v0.8.0_TEST_GUIDE.md#feature_335-v080-test-guide--cross-scene-taste-elevation).
- Goal: raise the cross-provider deliverable taste floor across all agent scenes (coding, research, reporting, visual/UI/Artifact) without bloating Turn-1 tokens, breaking prompt cache, adding task classifiers/work modes/config knobs, or coupling to `FEATURE_287` / `FEATURE_105`.
- Architecture:
  - **L0**: zero-net-token universal taste kernel in `worker.full.verification` / `delivery` (`tag: 'guidance'`, `-12 chars / -3 tokens` vs baseline, removable via `kodaxGuidance: 'omit'`) + Compaction preservation of design trade-offs and rejected over-engineering.
  - **L1**: wired AMA `getEphemeralSuffix` (`craft-reflection.ts`, covering both default `toolMode: 'script'` and `direct`, non-persisted, cache-stable) gated by `effort >= medium` and yielding to `endRun` (ADR-102), emitting Fact-First code change profiles (including holistic diff readback after `script_exec` batch edits) and research/data evidence-gap cues (`web_search` without full fetch or `[SOURCE_INCOMPLETE`, truncated `web_fetch`, and partially read `.jsonl/.json/.csv/.log/.md` files).
  - **Visual dual-skill split** (drawing from `vismith`): strengthened built-in `visual-review` with objective verification discipline (Check 0, concrete pixel-fact inspection, `0 error != ship`, bounded Rolling Image Retention loop; still no invented aesthetic preferences) and added compact built-in `visual-craft` for creation/beautification aesthetics and anti-slop guardrails (excluded on bugfix/design-fidelity tasks; independently toggleable via `session.policy.skills`).
  - **L2**: optional single-turn read-only fresh-context critique via native `spawn_agent` (`read_only: true`, `model_hint: "deep"`, child stays `direct` mode) — uses operator-configured `deepProvider`/`deepModel` when set, otherwise falls back to parent default model with zero new configuration; backed by T01 atomic provider/model routing and nested `modelTiers` preservation fixes.
- Eval (`tests/feature-335-taste.eval.ts`, 2026-12-06/07, 3-family pilot panel `zhipu/glm53flash` / `ds/flash` / `kimi` × 8 cases on default `script` mode, 24 cells/arm, main-session de-anchored blinded pairwise review): `recommend-ship` — Candidate **18/24 wins (75.0%)**, **12:2 material wins** (`kimi` 7/8, `ds/flash` 6/8, `zhipu/glm53flash` 5/8; Coding 5/6, Report 5/6, Research 4/6, Visual 4/6), `-9.8%` input tokens, `-13.6%` output tokens, `-21.5%` wall time, `-3.3%` cost (`$0.1105 → $0.1069`), 0 unauthorized redesigns on strict bugfix/fidelity guard `V2`. No dedicated research/report Skill added; full 4-family flagship panel unrun per tiered stopping rule (disclosed in ADR-106).

## 2026-12-06 FEATURE_334 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-06, unreleased for `v0.8.0`, rides protocol v2 revision 6). Spec:
  [v0.8.0](features/v0.8.0.md#feature_334-deferred-tool-loading-and-host-tool-call-correlation);
  decision record: [ADR-105](ADR.md#adr-105-deferred-tool-loading-and-host-tool-call-correlation);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_334](test-guides/v0.8.0_TEST_GUIDE.md#feature_334-v080-test-guide--deferred-tool-loading-and-host-tool-call-correlation).
- Source: KBot (Gemini). KBot lends many low-frequency business tools; each schema rides every request even when unused.
- `deferLoading: true` on `LocalToolDefinition`, `RunScopedToolDefinition` and `HostTool` (for infrequent tools; built-ins ignore it).
  - Omitted from `tools[]` from Turn 1; sorted one-line summaries (first sentence of `description`, no `shortHint` field) appended to `tool_search`'s description (`T_line`).
  - `tool_search("select:NAME")` returns the full schema plus a `tool_call` cue; model invokes via `tool_call` (direct name calls also execute), while `tools[]` stays byte-identical for prompt-cache stability.
  - Without built-in `tool_search` + `tool_call` the tool stays resident. Deferred tools are excluded from Script cell leaves.
  - Hooks, approval, Auto review and lent `endRun` / `handoff` see the original tool name and input; outer `tool_call` is not gated a second time.
  - Shared `applyDeferredToolLoading` runs on both the direct runner and managed (AMA) paths.
- `host_tool` `lease.request` gains optional opaque `toolCallId`: same string as `tool:before` / `tool:after` and `permission.toolCallId` (`<outerId>:<toolName>` for bridged calls). `callId` stays the key for `lease.complete`. Folded into unreleased protocol v2 revision 6.
- Guidance & discovery cleanup: `kodax_manual` routing section is omitted when that tool is unavailable; Host directory section removed, lent tools removed from `mcp_search`, and lent-only Runs without real MCP servers no longer expose `mcp_*` tools.
- Eval (`r4`, 540 cells, `zhipu/glm53flash` / `ds/flash` / `kimi`, `tests/deferred-tool-loading.eval.ts`): `recommend-ship` Arm `T_line` (`kbot` primary `78/81 = 96.3%` vs Arm `A` `80/81 = 98.8%` with `-30.3%` gross input tokens and `1.88` mean rounds; `coding` control `27/27 = 100%` vs `T_name` `22/27 = 81.5%`; `C_line` tied at `105/108`).
- Not included: native mid-conversation tool addition, a `shortHint` field, an automatic size threshold, per-tenant overrides, annotating built-ins, MCP changes, `toolCallId` on `host_tool_review` or `lease.call.get`, idle microcompact (ADR-050).

## 2026-12-06 FEATURE_333 Addition

- Status: Completed on `KodaX-next-dev` (implemented 2026-12-06 in `681a16933` / `fce4e5cff`, dead-UI cleanup finished in `93a8fcc0c`, re-verified 2026-12-13 for unreleased `v0.8.0`; manual release checks enter `v0.8.0` verification). Spec, decisions and tickets V01–V20:
  [v0.8.0](features/v0.8.0.md#feature_333-repl-interaction-and-visual-unification);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_333](test-guides/v0.8.0_TEST_GUIDE.md#feature_333-v080-test-guide--repl-interaction-and-visual-unification).
- Goal: finish what FEATURE_324 started. The v2 skeleton is in place, but about ten surfaces still use the old look, keys and mouse follow different rules on each surface, and a scripted pseudo-terminal pass (fullscreen, `KODAX_FULLSCREEN=0`, SSH environment) found defects.
- Measured defects (P0):
  - Fullscreen redraws the whole screen about 12 times a second during a Run: each animated terminal-title write goes through the external-write path and invalidates the previous frame (31 title writes, 31 clears, about 105 KB in 2.5 s). Inline mode has no clears.
  - A wheel-up while the transcript fits the screen detaches the view and hides later output.
  - The `Worked for…` row moves above the final answer once the next turn starts.
  - The top-bar context count switches source when a Run ends (42k to 876 in the capture).
  - Inline and SSH: stale rows stay on screen when the ask card replaces the composer.
  - One Ctrl+C on an empty idle composer exits.
  - A custom answer on the ask card keeps only the last character of a multi-character chunk (IME, paste).
  - Clicks ignore the column, so a click on the right panel selects a transcript row.
- Keyboard: every key goes through the registry with a scope. Esc leaves one layer at a time, and the double-Esc interrupt counts only with focus in the composer. Tab moves focus; Shift+Tab always switches the permission mode. Enter is the main action and Space expands. Lists and overlays share one set of move, page, jump and close keys. Ctrl+C clears, then interrupts, then asks for a second press before it exits. Every text field uses the composer's text buffer.
- Mouse: hit testing by region; the wheel scrolls what is under the pointer; panel rows, card options, suggestions, hint items and file names are clickable, each through the same action as its key. No hover tracking. The inline prompt surface keeps native terminal selection.
- Visual: blue marks only the current focus; a selected row is a band plus `❯`; each symbol has one meaning; overlays use one ruled frame and round boxes stay for the composer and cards. Suggestions, `?` help, the Ctrl+O footer and search, Ctrl+R, the todo strip, the session picker and the system hint rows get the v2 look. Components that no longer render are deleted.
- Motion: a caret on the streaming line, a one-frame band on state changes, a count of new lines while scrolled away, and a reduce-motion setting that defaults to off in every mode. Motion exists to show that KodaX is running and making progress: with the setting on, the spinner still steps once a second and the caret, elapsed time and counts keep updating.
- Hints: the bottom hint line is the only place that shows keys. It and the `?` page are generated from the registry, so they list only keys that work in the current state.
- Not included: hover highlight, right-click and middle-click handling, chord keys, user key bindings, theme work beyond splitting colour roles, classic readline REPL, Host protocol changes, permission-mode policy.
- User-visible key changes: idle Ctrl+C needs two presses to exit; Shift+Tab no longer moves focus backwards; the Edited row expands with Space instead of Enter; `q` closes the session list.

## 2026-12-06 FEATURE_332 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-06, unreleased for `v0.8.0`, protocol v2 revision `5 -> 6`). Spec:
  [v0.8.0](features/v0.8.0.md#feature_332-auto-review-sees-the-tools-resolved-target-describeforreview);
  decision record: [ADR-103](ADR.md#adr-103-the-auto-reviewer-sees-what-the-tools-owner-resolved-a-call-to);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_332](test-guides/v0.8.0_TEST_GUIDE.md#feature_332-v080-test-guide--auto-review-sees-the-tools-resolved-target).
- Source: KBot asked for the Auto reviewer to see the context its Host had resolved. Reshaped so the tool itself describes the call, not `tool:before`.
- Goal: a tool whose input is an opaque reference (a job id, a template id, a screen coordinate) can tell the Auto reviewer what the call will act on. The reviewer reads it beside the input as `<target_facts source="tool_owner">`.
  1. In process: `describeForReview(input, { signal, toolCallId })` on a tool definition; run-scoped tools through `reviewFacts` and `describeRunTool`.
  2. `host_tool` leases: `reviewFacts: true` plus `lease.request(kind: 'host_tool_review')`, answered by `host.answerToolReviews`. Never queued; 1024 characters; 3-second budget.
  3. Visual environments: an adapter may implement `describeAction`; `visual_act` is now `mutates-network` and goes to the reviewer.
- Failure is today's review: a throw, a timeout, an absent client or an empty answer leaves the request bytes unchanged.
- Eval (351 calls, $0.04, glm-5.3-flash / deepseek-flash / kimi-for-coding): today 45/99 on opaque targets, facts block 99/99, facts block plus a policy sentence 98/99. Shipped without a policy sentence.
- Same batch: Issue 473 (lent tools' projection and effect reach the reviewer; lent writes, undeclared and constructed tools are `mutates-network`), Issue 474 (stall sidecar keeps the text of mixed text and image results), Issue 475 (progress boundaries from declared effects; observe -> act -> observe is not a stall).

## 2026-12-05 FEATURE_331 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-05, unreleased for `v0.8.0`, rides protocol v2 revision 5). Spec:
  [v0.8.0](features/v0.8.0.md#feature_331-tool-result-ends-the-run-endrun);
  decision record: [ADR-102](ADR.md#adr-102-a-tool-result-can-end-the-run);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_331](test-guides/v0.8.0_TEST_GUIDE.md#feature_331-v080-test-guide--tool-result-ends-the-run-endrun).
- Goal: let a tool end the current Run normally, with no further model sample and without marking it cancelled. KBot's duty tools (`duty_mark_quiet`, `request_assignment_input`) need this; `run.stop()` reports cancelled and `handoff` waits for a person.
  1. **In-process tools (done)**: `StructuredToolResult.endRun?: { reason? }` completes the Run once the batch settles (`signal: 'COMPLETE'`, `signalReason`) on the managed and direct engines. Input that arrived during the batch, a `handoff` and a pause take precedence. A call a handler made itself never ends the Run; a Script cell's leaf does, like a native call (Issue 472). `tool:after` keeps `endRun` and a fail-closed hook drops it. The Runner primitive gains `RunnerToolResult.endRun`, `RunResult.endedByTool` and `holdRunOpen`, and the orphaned `metadata.isTerminal` signal is removed.
  2. **`host_tool` leases (done)**: `lease.complete(kind: 'host_tool').result` and the `HostToolHandler` return gain optional `endRun` and `handoff`, with the same meaning as an in-process result. The Host rejects a malformed one with `invalid_params`. This rides FEATURE_330's protocol v2 revision 5.

## 2026-12-05 FEATURE_330 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-06, unreleased for `v0.8.0`, protocol v2 revision `4 -> 5`, C1–C6). Spec:
  [v0.8.0](features/v0.8.0.md#feature_330-orthogonal-code-mode-toolmode-script-structured-projection--host-runstarttoolscript_exec);
  decision record and eval evidence: [ADR-101](ADR.md#adr-101-the-work-surface-and-the-tool-orchestration-shape-are-separate-selections);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_330](test-guides/v0.8.0_TEST_GUIDE.md#feature_330-v080-test-guide--work-surface--tool-mode-per-tool-scriptcallable--protocol-revision-5).
- Goal: decouple domain work surface from script tool orchestration and close Script runtime gaps for embedded Host SDK consumers without adding product/scheduler bloat:
  1. **P0 (C1)**: guard `recordToolResultProjection` by `id === block.id`; fix `pilot.ts` dropping `sourceContent` and `data` on display-layer truncation (`mcp_call` 40 KiB / `web_fetch` 24 KiB) while preserving strict withdrawal on `tool:after` or in-place `onToolResult` mutation/error; add `web_fetch` `sourceContent` and `glob` JSON `files` data.
  2. **P1 (C2)**: extract mode-agnostic `assertScriptExecutorAvailable()` and support `run.startTool({ tool: 'script_exec', input: { code, bindings? } })` before `runToolDispatch` for non-LLM bounded script cells on `workMode: 'agent'` sessions (zero RepoIntel warmup, deep-frozen `bindings`, fail-closed `script_executor_unavailable`, lossless `ScriptCellResult` JSON via `item.read`).
  3. **P2 (C3–C6)**: builtins default `scriptCallable: false` (only the 36 existing `pilot.ts` allowlist builtins marked `true`), extension/host tools default `true` with `lease.ts` `HostTool` & `Lease` view carrying `scriptCallable?: boolean`; narrow `workMode` to `'agent' | 'coding'` (strict in Host v2; unified lazy-normalization helper across `session-settings`, Run `effectiveConfig` & `generation-recovery.json` plus `OPTION_KEYS += 'toolMode'`; CLI/REPL `--work-mode script` alias maps before v2), introduce orthogonal `toolMode: 'direct' | 'code_mode' | 'code_mode_only'` (default `'direct'`, switchable at idle boundary, static name-only `script_exec.description` in `code_mode`, `'direct'` forced on subagents / non-`intersect` overrides / side chat, `withScriptModeGuidance` retained under `kodaxGuidance: 'omit'`), exempt `script_exec`/`script_wait`/`script_read` from outer `tool:before` (inner leaves stay 100% gated), and run the C6 cross-model/provider compatibility eval gate.

## 2026-12-05 FEATURE_328 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-05, unreleased for `v0.8.0`, ADR-100, S1–S4 + review fix). Spec:
  [v0.8.0](features/v0.8.0.md#feature_328-tool-runtime-security-hardening-read-path-guard--bash-spool-parity);
  decision record: [ADR-100](ADR.md#adr-100-tool-runtime-hardening-extension-readpost-process-guards-meta-tool-session-policy-and-provider-verification);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_328](test-guides/v0.8.0_TEST_GUIDE.md#feature_328-v080-test-guide--tool-runtime-security-hardening-read-path-guard--bash-spool-parity).
- Goal: close internal tool-runtime security and encoding gaps without adding protocol surface:
  1. `isBashReadCommandAutoAllowed`: block Windows `PATHEXT` current-directory shadowing and `.git` symlink / `.git/config` external-execution keys & dangerous `GIT_*` env vars (clean submodule repos preserved).
  2. `toolGlob` pre-enumeration boundary guard (reject escaping absolute/`..` patterns) + lightweight `KodaXExtensionAPI` `path:read` guard hook (`{ sessionId?, path, kind }`, zero-allocation sync fast-path, fail-closed) enforced before directory expansion and file admission in `glob`/`grep`/`read`/`ctx.assertReadablePath`.
  3. Bash overflow spool UTF-8/GBK parity + SDK-encapsulated `readBashCaptureArtifact` (no external parsing of private filenames/seals) + `resolveToolOutputDir` (`KODAX_TOOL_OUTPUT_DIR > ctx.configHome > global`).
  4. Default Skill directory symlink traversal guard.

## 2026-12-05 FEATURE_329 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-05, unreleased for `v0.8.0`, ADR-100, protocol v2 revision `3 -> 4`, E1–E5 + review fix). Spec:
  [v0.8.0](features/v0.8.0.md#feature_329-embedded-host-extension-toolafter-meta-tool-session-policy--providerverify);
  decision record: [ADR-100](ADR.md#adr-100-tool-runtime-hardening-extension-readpost-process-guards-meta-tool-session-policy-and-provider-verification);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_329](test-guides/v0.8.0_TEST_GUIDE.md#feature_329-v080-test-guide--embedded-host-extension-toolafter-meta-tool-session-policy--providerverify).
- Goal: eliminate embedded-host private-detail coupling with minimal, transport-clean contracts:
  1. Fail-closed `tool:after` extension hook (30s default timeout + `abortSignal` cancellation, covers built-ins & `host_tool` leases with consistent `toolCallId`), `tool:before` `targetPath` for `undo`, and `StructuredToolResult.metadata` on `bash` & `web_fetch`.
  2. `session.policy` optional `mcpServers`, `skills`, and `skillExecution: { dynamicContext?, hooks? }` (narrow-only invariant).
  3. `provider.verify` RPC (zero persistence, zero global registry pollution), optional `apiKeyEnv` in `provider.custom.upsert`, plane-safe `provider.list` (`protocol` public; `baseUrl`/`apiKeyEnv` `localResult` only), and `ViewItem.notice.code` (`output_limit` | `rate_limit` | `network` | `provider_declined` | `compaction`).

## 2026-12-05 FEATURE_327 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-05, ADR-099 / ADR-091 amendment, R1–R5 + review fix). Spec:
  [v0.8.0](features/v0.8.0.md#feature_327-session-read-only-roots-temporary-session-visibility-and-adr-091-top-level-policy-tightening);
  decision record: [ADR-099](ADR.md#adr-099-session-read-only-roots-and-default-hiding-of-temporary-sessions);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_327](test-guides/v0.8.0_TEST_GUIDE.md#feature_327-v080-test-guide--session-read-only-roots-temporary-session-visibility-and-adr-091-top-level-policy-tightening).
- Goal: deliver three domain-agnostic Runtime / SDK primitives needed by KodaX CLI, KodaX Space, and third-party `@kodax-ai/kodax` embedders without leaking application-specific knowledge-base logic into KodaX Core:
  1. Session-level `readOnlyRoots` (symmetric to `writableRoots` on `session.settings.update/get`, local plane, cap 16): hard-refused for `write`/`edit` across every permission mode including `full-access`, enforced via OS shell sandbox `denyWrite` in `plan`/`accept-edits`/`auto` (including read-only holes inside `workspaceRoot` or `writableRoots`), validated against `writableRoots`/`workspaceRoot` nesting conflicts for Windows `acl.rs`, and added to Windows sandbox `allowRead` when outside `workspaceRoot`/`USERPROFILE`/`KODAX_HOME`.
  2. `session.list` `includeTemporary?: boolean` (default `false`, symmetric to `includeArchived`), automatically covering `host.view` (`observeHost`) and cross-session `list_sessions` so `temporary: true` background Sessions do not flash in Session lists while remaining addressable by `sessionId`.
  3. ADR-091 top-level policy tightening: restrict KodaX's own top-level state directory names (`runtime`, `processes`, `learned`, `integrations`, `sandbox-runtime`, `mcp-tokens`, `mcp-clients`) in `agent-home-policy.ts` to `parts[0]` only so nested subdirectories under open `KODAX_HOME` areas (such as `wikis/<id>/wiki/runtime/`) are not falsely blocked, while keeping generic credential/secret filename protection intact.
- Scope boundary: Wiki file-protocol metadata (`.wiki/`), templates, snapshots/undo, deterministic linting, mount prompt assembly, and product-specific `wiki` Skill stay in upper-layer applications (e.g. KodaX Space) rather than `@kodax-ai/kodax` Core.

## 2026-12-04 FEATURE_325 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-04, ADR-098; target promoted from `v0.7.100` to `v0.8.0` 2026-12-05). Spec:
  [v0.8.0](features/v0.8.0.md#feature_325-rolling-image-retention);
  decision record: [ADR-098](ADR.md#adr-098-rolling-visual-retention-and-atomic-boundary-run-suspension--handoff);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_325](test-guides/v0.8.0_TEST_GUIDE.md#feature_325-v080-test-guide--rolling-image-retention).
- Goal: allow multimodal tool results (e.g. 20–50 step GUI/browser automation screenshots) to declare a visual `retention` slot (`slot`, `keepLatest`, optional hysteresis `evictAt`, optional `label`) so older frames in the same slot automatically fold into lightweight text placeholders before provider requests, while preserving canonical history, Prompt Cache hit rate, and `visual_inspect` lookback via Host `.media` auto-pinning.
- Scope boundary: platform-neutral runtime capability only; no OS/GUI capture code enters `@kodax-ai/kodax`. Cross-process `host_tool` lease multimodal return is deferred (current embedder KBot uses in-process `createKodaXHost({ extensions })` + `api.registerTool`).

## 2026-12-04 FEATURE_326 Addition

- Status: Completed on `KodaX-next-dev` (2026-12-04, ADR-098, protocol v2 revision 3; target promoted from `v0.7.100` to `v0.8.0` 2026-12-05). Spec:
  [v0.8.0](features/v0.8.0.md#feature_326-run-level-pauseresume-and-handoff-interaction);
  decision record: [ADR-098](ADR.md#adr-098-rolling-visual-retention-and-atomic-boundary-run-suspension--handoff);
  test guide: [v0.8.0_TEST_GUIDE.md#FEATURE_326](test-guides/v0.8.0_TEST_GUIDE.md#feature_326-v080-test-guide--run-level-pauseresume-and-handoff-interaction).
- Goal: provide a complete Run-level human takeover loop on protocol v2 (`HOST_PROTOCOL_REVISION` `2 -> 3`):
  1. Active takeover: `run.pause({ runId, reason? })` suspends at the next atomic tool boundary without aborting in-flight tool effects, and `run.resume({ runId, note?, attachments?, localAttachments?, leases? })` resumes the same Run with human notes and latest screenshots.
  2. Passive takeover: first-class `interaction` `kind: 'handoff'` triggered either by a structured tool result or by `tool:before` returning `{ decision: 'handoff', ... }` (never replaying an intercepted call after human takeover), answered via `interaction.respond({ kind: 'handoff', status, note?, attachments?, localAttachments? })`.
- Architecture: both paths share one atomic boundary suspension controller + durable generation checkpoint + `Run.waiting` (`paused` / `handoff`), pausing `maxDurationMs` countdown while suspended and surviving Host cold restarts. REPL/TUI UI cards for handoff/pause remain out of scope here.

## 2026-12-02 FEATURE_323 Addition

- Status: **Completed on `KodaX-next-dev`** (W1–W7 implemented 2026-12-03, promoted to Completed 2026-12-10, unreleased for `v0.8.0`; manual checklist enters `v0.8.0` verification). Owner decision (2026-12-02, revised the same day): it
  ships in the release that ships protocol v2, so that release waits for
  it. Its Host methods and events are additive to the v2 contract. Spec,
  the owner's decisions (Stop keeps background work and holds its wakes
  until the user's next input; no-Host `spawn_agent` waits in the tool;
  automatic wakes capped at 20; wakes needing a client lease wait for that
  client) and tickets W1–W7:
  [v0.8.0](features/v0.8.0.md#feature_323-session-wake-background-notifications-monitor-schedules-and-cross-session-messages).
  Place in the next-dev plan: M5 of the retired SDK v2 plan (`sdk-v2-remote-runtime-plan.md`, closed in `v0.8.0-alpha.1`; see Git history).
- Absorbs FEATURE_279 as its cross-Session phase. F279's design in
  [v0.8.10](features/v0.8.10.md#feature_279-same-runtime-root-task-messaging--durable-safe-boundary-inbox)
  stays the reference for identity, provenance and acknowledgement; its
  deferral of "starting an idle target Run" is dropped, because the wake
  entry below does that.
- Goal: a Session whose main Agent has nothing to do is idle (input usable),
  and any of these starts its next turn without user input: a background
  shell exits, a background child Agent finishes, a monitored output line
  matches, a schedule fires, another Session sends a message.
- Today (checked on `KodaX-next-dev` `ea6098b33`):
  - Child Agent completion wakes the model only inside the same Run.
    `runWithIdleYield` (`packages/agent/src/orchestration/runner-with-idle-yield.ts`)
    parks the Run while children are active, capped at 64 iterations; the
    Host shows it as `waiting_agent`. Once the Run ends, nothing starts an
    idle Session.
  - `bash` `run_in_background` writes output and an `[Exit: N]` footer to a
    file and tells the model to read it later. There is no notification and
    no tool to list or stop background shells. The background process is
    stopped when the tool's abort signal fires.
  - No Monitor, no schedules, no cross-Session messages. The only timer is
    `src/runtime-daemon/maintenance-scheduler.ts`. A2A inbound opens its own
    `a2a-<contextKey>` Session.
  - The Host already has the per-Session product input queue: an
    `after_turn` input to an idle Session starts a Run at once, to a busy
    one it is queued; `steer` and `redirect` exist (`src/sdk-runtime.ts`,
    `src/session-input-queue.ts`).
- Shape:
  1. Wake entry. A producer writes a durable, id-stable synthetic input to
     the Session's existing input queue: idle starts a Run, busy delivers at
     the next safe boundary or after the turn. This is the only path that
     starts a turn without a user. Child Agent and workflow completion move
     onto it; `runWithIdleYield`, the 64-iteration cap and the
     `waiting_agent` hold are deleted, not kept beside it. Accept: a child
     finishing after the root Run ended starts a new turn; one event is
     delivered once; undelivered events are replayed after a Host restart.
  2. Background shells: a notification after `[Exit]` is written, a registry
     on `packages/agent/src/runtime/managed-child-processes.ts`, tools to
     list and stop them; the tool result says the model will be told when
     the command ends.
  3. Monitor tool: stream a process's output, one inbox event per matching
     line, rate-limited so a burst of matches cannot fill the context.
  4. Schedules: cron and one-shot delay, persisted per Session, owned by
     the Host that holds the home (ADR-075; daemon, library or stdio shell
     alike). With no Host running nothing fires; on the next start each
     missed schedule fires once. A self-paced loop is a one-shot delay. A
     turn started by a schedule cannot create schedules.
  5. Cross-Session messages per F279: list Sessions, send to one; an idle
     target wakes through step 1.
  6. Optional: A2A inbound delivered into an existing Session.
- Open for the spec:
  - Child Agents and background shells must outlive the Run that started
    them. What Stop does to them (Claude Code keeps background work
    running), and what the Session's busy state means while they run.
  - The in-process `runKodaX` family has no Host to wake it. Once idle-yield
    is gone, decide whether it waits for its children before returning or
    does not offer background children.
  - Client-initiated starts stay outside the wake entry. Client resume of
    an Actor checkpoint is gone (ADR-095, F314 T14, 2026-12-02): after a
    Host restart a client-started Actor turn ends `interrupted`, and only
    `run.recover` resumes the children of the Run it restarts. No pinning
    test is needed for this feature. `resumeCheckpointTurn`
    (`packages/agent/src/actors/controller.ts`) still only continues the
    Actor's current unfinished turn and refuses, in the same `mutate` that
    launches, when that turn already has an executor. The invariant is one
    executor per Actor turn (Actor turns run beside the root Run by
    design), so a wake through the input queue does not intersect it. Spec check: a
    wake that starts a new root turn while an older root turn still holds a
    checkpoint.
  - Loops between producers: two Sessions replying to each other, a Monitor
    matching its own output. One bound, with the reason the model is told.
  - Host protocol: a Session-woken event with its source, and schedule
    create/list/delete. v2 network parity applies: remote users and service
    callers get the same abilities unless there is a concrete reason.
- Constraints: new and changed tool descriptions follow ADR-033 and get a
  prompt eval per `benchmark/EVAL_GUIDELINES.md`, checking that the model
  ends its turn and waits instead of polling, and that Monitor is not
  overused; the plan lists SDK changes and client contracts only (Space
  adapts in its own thread); gates converge; the next-dev bundle ceiling
  holds (no cron dependency).
- Peers (read 2026-12-02 by research Agents, not re-verified line by line):
  opencode writes to a durable inbox then calls `wake(sessionID)`
  (`packages/core/src/session/run-coordinator.ts`, `automation.ts` with
  at/every/cron/event triggers and a leased single scheduler); ZCode drains
  one priority queue of runtime commands and drops notifications made stale
  by a rewind; codex reserves the next turn in one admission lock
  (`reserve_pending_work_turn`); pi's `sendCustomMessage(msg, {triggerTurn,
  deliverAs})` holds a message that arrives between a tool call and its
  result.

## 2026-12-03 FEATURE_324 Addition

- Status: **Completed on `KodaX-next-dev`** (U01–U19 implemented 2026-12-05, promoted to Completed 2026-12-10, unreleased for `v0.8.0`; remaining interaction/visual polish transfers to `FEATURE_333`). P1–P4 of the
  plan are ticket groups of this one feature; no switch between the old and
  the new interface. Spec, the owner's decisions and tickets:
  [v0.8.0](features/v0.8.0.md#feature_324-tui-v2-interface).
- Goal: the interactive REPL matches the product's TUI v2 design — span
  rows with markdown, folded tool runs (Explored / Edited / Ran), thought
  duration, an ask card that replaces the input, a top bar instead of the
  status bar, a task panel (todos, child Agents, background shells), a
  session list for the whole project, terminal title and notifications —
  and every action is reachable by keyboard.
- Data boundary: the REPL is already a v2 Host client (`connectReplHost`,
  `src/repl-host/`). New TUI data comes from new `InkClientPlane` port
  methods implemented with v2; missing data is added to the v2 contract,
  never to the v1 adapter that FEATURE_314 T15 deletes.
- v2 additions it brings: item `endedAt`, Session `titleSource` and
  `lastRun.summary`, `session.rename`, session view `suggestion`,
  `backgroundShells` status / exit code / end time, and an actor target for
  `view.subscribe`. Titles and next-step suggestions are generated by the
  Host, so Space and Web clients get them too.
- Defects found while comparing (raw ask JSON, absolute tool paths, todos
  cleared at turn end, status bar overflow) are not patched separately on
  mainline (owner, 2026-12-03: no data loss, use not blocked); the tickets
  fix them and acceptance checks each one is gone.
- Peers checked for titles, suggestions, terminal title, notifications,
  background shells and colours: Claude Code (docs and CHANGELOG), codex,
  pi, opencode, ZCode and grok-build (source). Local research notes:
  `docs/research/2026-12-03-tui-v2-plan.md` (not tracked).

## 2026-12-01 FEATURE_322 Addition

Completed for `v0.8.0` on 2026-12-11 (unreleased). ADR-094 item 10 moves
the Host and its service-split engine to `packages/host`. REPL consumes the
shared headless services. H01–H05 retired v1 Client exports, closed the
remaining FEATURE_093 command cycle and preserved the public subpaths and
Host v2 wire contract. [Design](features/v0.8.0.md#feature_322-host-package-engine-file-split-and-sdk-surface-cleanup) · [Acceptance](test-guides/v0.8.0_TEST_GUIDE.md#feature_322-host-package-and-sdk-surfaces).

## 2026-12-01 FEATURE_321 Addition

- Status: **Completed on `KodaX-next-dev`** (implemented 2026-12-02, promoted to Completed 2026-12-10, unreleased for `v0.8.0`). It ships in the release that ships protocol v2 (owner
  decision 2026-12-01), so that release waits for its acceptance list.
  Decision: ADR-094 items 1–7. Design block, spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_321-host-library-with-memory-and-stdio-transports).
- Confirmed by the owner 2026-12-01: the in-process Host is public, which
  reverses one sentence of the FEATURE_298 cutover (ADR-094, "Relation to
  the 2026-10-29 cutover"); `createKodaXHost` is exported from `./runtime`;
  the stdio form is `kodax host serve --stdio` and the client entry is
  `spawnKodaXHostClient`.
- Source: the owner's 2026-12-01 review of what the daemon costs a third
  party that embeds KodaX, and the decision to end the v2 refactor at the
  best architecture instead of adding one small entry on top.
- Why: the Host can only be had as a separate process. A program that owns
  its home must still start `kodax host serve`, find it through lock, state
  and token files and pass a launcher built for machines where clients of
  several versions share one home.
- Scope:
  - `createKodaXHost({ home })` on the `./runtime` subpath builds the Host
    in the calling process; `host.connect()` returns a `KodaXHostClient`
    over a memory transport with the `owner` role.
  - `kodax host serve --stdio` serves one owner connection on stdin and
    stdout and exits when stdin ends; `spawnKodaXHostClient` on `./client`
    starts it and returns the same client.
  - `kodax host serve` becomes a shell over the same library: listeners
    plus signals, exit, the log mirror and detached start.
  - The lock record tells a launcher that the holder accepts no outside
    connection, so it fails at once and names the holder.
- Not in scope: a callback-style engine API; several Hosts in one process;
  a listener API for embedders; helper wrappers over leases and
  interactions.
- Relation to FEATURE_314: independent after one shared prefactor (the
  Host core that every transport attaches to). The memory transport does
  not wait for v2 handlers to leave the v1 dispatcher.

## 2026-11-26 FEATURE_320 Addition

- Status: Completed 2026-11-26 on `KodaX`, shipped in `v0.7.97-rc.3` (owner decision 2026-11-26: build on mainline, not next-dev). ID 320 skips 318–319,
  which `KodaX-next-dev` already uses. `KodaX-next-dev` touches `packages/artifacts` only through the format-agnostic
  `host-port.ts`, so the merge back is expected to be clean.
- Source: visual-review covers GIF, video and animation as method only; `artifact_render`/`artifact_capture` reject
  them, `read` sends only the first GIF frame on Anthropic routes, and animated WebP returns `animated-webp`.
- Scope: temporal `artifact_capture` samples GIF and animated WebP through the prepared Chromium (`ImageDecoder`, no new
  dependency) and MP4/MOV/WebM through an embedder-supplied absolute `ffmpegExecutable`; `artifact_open` reports the
  timeline. Sending video natively to providers is out of scope.
- Design block: [v0.7.97](features/v0.7.97.md#feature_320-temporal-artifact-evidence-for-gif-animated-webp-and-video).

## 2026-11-25 FEATURE_319 Addition

- Completed 2026-12-10 for the unreleased v0.8.0, Host protocol v2 revision 7 (M01–M04).
- Direct MCP calls and default Script cells stream progress to the live tool item. Resource reads accept cancellation, support expanded URI templates and preserve the full Script result. Equivalent JSON appears once in model output. Non-image blobs have explicit text or binary representations.
- Initial scope decision (2026-12-10) retained the zero-dependency MCP client and QuickJS executor. Filesystem projection, subscriptions and resource TTL caching were deferred. The MCP Skills extension remains a separate follow-up.
- [Design](features/v0.8.0.md#feature_319-mcp-tool-call-progress-and-protocol-hardening), [ADR-110](ADR.md#adr-110-mcp-progress-belongs-to-the-live-tool-item), [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_319-mcp-progress-and-resource-reads).

## 2026-11-23 FEATURE_318 Addition

- Status: Completed on `KodaX-next-dev` 2026-11-24, unreleased; ships with the SDK v2 work.
- Why: command help and lists are hand-kept in about ten places that already
  disagree; README shows flags the CLI rejects; `kodax daemon` management runs
  on v1, which goes in 0.7.100; `restart` cannot start a stopped Host; health
  has three vocabularies and `doctor` never checks the Host.
- Owner decisions (2026-11-23): `kodax daemon` becomes `kodax host`, with
  `daemon` as a hidden alias until 0.7.100; common old forms keep an alias for
  a while, broken or useless ones are removed with an error naming the new
  form; JSON-only commands print text by default and take `--json`.
- Decisions: ADR-082. Design: HLD §12. Test guide: [FEATURE_318](test-guides/FEATURE_318_v0.7.97_TEST_GUIDE.md).

## 2026-11-23 FEATURE_316 Addition

- Status: Implemented on `KodaX-next-dev` 2026-11-23, unreleased; ships with the
  SDK v2 work. Owner decision (2026-11-23): a separate feature, done right after
  the SDK v2 protocol work in the same push.
- Why: the default approval timeout goes from 5 to 30 minutes with the SDK v2
  work, so a remote user who steps away can still answer. A provider cache with
  a five-minute lifetime then expires while the Run waits, and the next request
  writes the whole prompt again. The wait always ends in a next request: an
  approval continues the Run, and a timeout rejects the call and the model goes
  on another way.
- Shape, following pi (`packages/ai/src/cache-warming.ts` and
  `packages/coding-agent/src/core/cache-warmer.ts`, pi commit `edfe6b2ef`):
  - When no newer model request goes out before the cache entry would expire,
    resend the last one with a one-token output cap (at 90% of the entry's
    lifetime, at least ten seconds early). This covers the whole Run: an
    approval or question wait, a long tool, a slow child agent.
  - Each refresh must be expected to save at least five cents: the chance the
    entry is reused times the rewrite it avoids, minus the refresh. The chance
    is 1 while the Run is active and 0.15 after it ended, as in pi.
  - Stop 60 minutes after the last real request while the Run is active, and
    30 minutes after it once the Run has ended.
  - Skip models where the replay changes the cache key, such as Anthropic
    budget-based thinking.
  - Count refresh usage in the Session's stats, kept apart from model turns and
    out of the model context.
- Needs: a cache lifetime per model and retention tier in the model catalog;
  `cacheRetention` and `cost-rates.ts` already exist in `packages/llm`.
- Setting: `cacheWarming`: `off`, `run` (only while a Run is active) or
  `idle` (also after a Run, while the Session waits for its next message; the
  default). It is a config key, env `KODAX_CACHE_WARMING`, an SDK
  `KodaXOptions` field and a v2 `config` key. The prompt-cache off switch
  forces `off`. Owner decision (2026-11-23): align with pi, including idle
  warming, and expose the switch to the SDK.
- As built:
  - Policy in `packages/llm/src/cache-warming.ts`; the timer in
    `packages/coding/src/agent-runtime/prompt-cache-warmer.ts`. Each Run (root
    and child) has a warmer that remembers each completed model turn and
    pauses while a turn streams. A root Run of a Session shares the Session's
    warmer, which keeps warming after the Run ends and hands over to the next
    Run. The Host cancels it when the conversation or model changes: rewind,
    branch switch, compaction, settings, archive, promote, Session release, a
    config change of `cacheWarming` or the prompt-cache switch, and shutdown.
  - Refreshes run in the async context captured at Run entry, so they use the
    Run's config, credentials and request observer.
  - The catalog declares `cacheCapabilities.shortTtl: "5m"` for the direct
    Anthropic API only; proxies and compatible endpoints declare none and are
    not warmed.
  - The refresh is the request's own options minus event callbacks, with
    `maxOutputTokensOverride: 1` and `singleAttempt`. It goes out as credential
    purpose `cache_refresh`, so Session statistics list it as its own request
    and the Run transcript and turn usage never see it. A client that lends the
    key is asked with purpose `utility`, so the v1 and v2 wire contracts stay
    unchanged and clients built before this feature keep lending keys.
  - A refresh due later than half the remaining margin is skipped, since the
    entry is likely gone.
  - A failed refresh stops warming for that request (未经用户确认). pi
    reschedules; a retry would come after the entry expired and pay for a full
    rewrite.
  - No idle warming when the key was lent by a client for the Run
    (未经用户确认): the loan ends with the Run, so a refresh could not get a
    key. Host-owned keys keep warming.
  - The mode name `run` (未经用户确认); pi calls it `streaming`.

## 2026-11-23 FEATURE_315 Addition

- Status: **Planned for `v1.3.0`** (promoted from `v0.8.25` by owner decision 2026-12-24; previously scheduled after `v0.8.20` on 2026-12-10). Owner decision (2026-11-23): AG-UI support is a
  future feature; the v2 protocol stays as it is. Start when a real client
  wants to drive KodaX from an AG-UI frontend (CopilotKit, Microsoft Agent
  Framework clients, Vercel Chat SDK and the like).
- Shape: an AG-UI 1.0 endpoint (HTTP POST in, SSE out) on the Host's HTTP
  listener, behind the same token/JWT auth. It calls v2 methods only; nothing
  in the v2 contract changes. It can share the HTTP carriage of M2 item 4 (the
  HTTP+SSE fallback) in `designs/sdk-v2-remote-runtime-plan.md`.
- Mapping:
  - `threadId` → Session, created with `session.create` and a `requestId`
    derived from the thread, so a repeated first request finds the same Session.
  - `runId` plus the last new user message → `input.submit` with
    `requestId = runId`. The Host owns history, so earlier `messages` are not
    replayed; a history that disagrees with the Host's is refused or sent to
    `session.fork`.
  - View patches → `TEXT_MESSAGE_*`, `TOOL_CALL_*`, `REASONING_*`; text the
    provider replaced → `MESSAGES_SNAPSHOT`; child agents → `SUBAGENT_*`.
  - Approvals and questions → the stream ends with an `interrupt` outcome
    while the Host Run keeps waiting; the next request's `resume[]` →
    `interaction.respond`.
  - Frontend tools → `pendingToolCallIds`; the next request's tool messages →
    `lease.complete`.
- Hard parts: one AG-UI stream follows one Run, so the adapter filters the
  Session view down to the Run it started; interaction and reverse-call
  deadlines must outlast the gap between two requests; AG-UI has no message
  for a client to ask for cancellation.
- Not in scope: making v2 itself AG-UI shaped. AG-UI keeps history on the
  client, has no stream resumption, no multi-client view and no auth; v2
  needs all four.

## 2026-11-23 FEATURE_317 Addition

- Status: Completed 2026-11-23, shipped in `v0.7.97-rc.2`. ID 317 skips 314–316, which
  `KodaX-next-dev` already uses.
- Source: the 2026-11-23 RepoIntel audit. The name-matched semantic index (sample call-target precision
  42.7%, recall 55.1%) was on the default tool surface, in automatic context injection and in background
  builds; it cached inside the user repository and answered timeouts and misses with placeholder results.
- Owner decisions (2026-11-23, amended 2026-11-26): v2 is a Rust Host-supervised engine (historical design record `docs/designs/repointel-v2-2026-11-23.md` retired to Git history); phase 0 shipped first on the old engine — default
  surface limited to overview, changed scope and diff, semantic tools opt-in via `full`/`light`, honest
  output, storage out of the repository, ADR-033 prompt calibration with an eval, and a truth baseline. Phase 1/2 (`find_symbol`, `file_outline`, Repository Map) completed behind opt-in `KODAX_REPO_INTELLIGENCE_ENGINE=v2` after task A/B returned `recommend-iterate`; Phases 3–4 are paused and the legacy engine is retained until new evidence warrants re-evaluation.
- Scope: phase 0 only. Phases 1–4 of the design record (Rust engine, module resolution and repository map,
  on-demand precise layer, BM25 lookup) and the old-engine removal are not part of FEATURE_317; each gets its
  own feature ID when it starts.
- Design block: [v0.7.97](features/v0.7.97.md#feature_317-repointel-phase-0--honest-default-surface).

## 2026-11-22 FEATURE_314 Addition

- Status: Planned. Owner decision (2026-11-22): remove Host protocol v1 in
  `v0.7.100`, or in `v0.8.0` if that comes first. 0.8.0 sorts after 0.7.100,
  so `src/host-protocol-v1-removal.test.ts` checks one line: it fails from the
  first 0.7.100 build, prereleases included, and CI stops that release.
- Why a window: one Host serves every client of its home, whatever their
  version (ADR-075). Space upgrading often does not help an old global
  `kodax` CLI, an old Zed ACP or a program built on the v1 client when they
  connect to a Host a newer Space started. The test makes sure the window
  closes.
- Scope, in order:
  - Move KodaX's own v1 callers to v2: print mode, `-r` session lookup and
    the `daemon` commands in `src/kodax_cli.ts`; the v1 start and probe
    inside `ensureKodaXHostClient` (`src/local-host-client.ts`);
    `src/recovering-runtime-client.ts`; the v1 product client exported from
    `src/sdk-runtime-public.ts`.
  - Then the Host logs one deprecation warning per v1 client instance. It waits
    for the step above because v1 `initialize` carries no client version: while
    KodaX itself still opens v1, the warning would fire for current clients.
  - Delete the v1 dispatch and its tests, the v1 REPL adapters
    (`src/cli-client-plane.ts`, `tests/repl-v1-auto-mode-control.ts`) and
    the removal test. (`src/repl-learning-binding.ts`, listed here until
    2026-12-01, no longer exists.)
  - CHANGELOG: the deprecation is announced under [Unreleased] now; the
    release that removes v1 lists it under Breaking.
- Prerequisites found by the 2026-11-23 protocol review (the owner agreed):
  - `actor.spawn` and `actor.followup` on v2; Space uses `followup`.
  - M1c item 3. Changed 2026-11-26: no authorizer lease. Space's experts
    map onto the Session policy, which gained `defaultSkill`; a recovered
    Run keeps its persona and queued inputs use the current Session leases.
    Landed 2026-11-26.
  - `kodax acp` on v2: it opens the v1 client today
    (`src/acp_server.ts` `ensureKodaXClient`).
  - The `kodax a2a` probe on v2, which keeps `agent.registration.*`
    for the local owner.
  - Print mode reads the v2 Session view the way the REPL does, and its
    `run.result` fields come from the v2 Run outcome.
  - The Run outcome carries the final text, `outputItemId`, `usage`,
    `signal`/`signalReason` and `limitReached` before it freezes.
  - A v2 memory management group (list, read, create, update, forget,
    approve or reject candidates) open to network `user` and `service`,
    designed together with opening `learning.*`. It replaces Space's v1
    memory calls and closes Issue 411.
- Progress (2026-11-24): every prerequisite above has landed on
  `KodaX-next-dev` except M1c item 3, which landed 2026-11-26. Of KodaX's
  own v1 callers, print mode, `-r`, ACP and the a2a probe
  are on v2; the `daemon`/`host` health probe (`observeRuntimeDaemonHealth`),
  the v1 path in `ensureKodaXHostClient`, `recovering-runtime-client` and the
  exported v1 client remain.
- Progress (2026-11-24, later): v2 `host.get` reports `host.build`
  (`origin`, `fingerprint`), which the launcher needs to tell a newer build of
  the same version. The remaining callers still cannot simply switch: a Host
  from before v2 answers only v1, and replacing an idle older Host needs v1
  `runtime.daemon.inspect` and shutdown on it. Owner decision (2026-11-24):
  keep a minimal v1 fallback (inspect and shutdown) only for such Hosts, and
  delete it with v1 in `v0.7.100`.
- Progress (2026-11-26): the Host logs the deprecation warning, once per v1
  client instance, on the client's first product request over v1. `ping`,
  `runtime.*`, `daemon.*` and the transport's `request.*` frames do not count,
  and probe connections never warn. So the warning no longer waits for the
  launcher: KodaX's own v1 traffic only starts, probes and stops Hosts.
  `src/local-host-client.test.ts` checks that a real start and restart leave
  no warning in the Host log.
- Launcher scope (2026-11-26): moving the launcher and the health probe to v2
  is more than a wire swap. Their v1 `initialize` carries what v2 has no field
  for yet: the lifetime the client asks for (`daemonLifecycle`, idle exit),
  startup admission (`connectionPurpose: 'startup'`), the Host's retention,
  and the capability flags that decide whether to replace a Host. It needs
  those added to v2 and a rewrite of the startup coordination in
  `src/sdk-runtime.ts` (`connectKodaXRuntimeInternal` and its helpers) and
  `src/runtime-daemon/process.ts`. It moves with this feature, before the
  v1 deletion. A v2 Host that lacks the new fields is handled like any older
  Host: replaced when idle, used as it is when busy.
- Risk: the window counts from the release that ships v2. If v2 ships after
  `v0.7.98`, fewer than two versions carry both protocols; recheck the line
  then.
- Scope extension (2026-12-01, ADR-094 items 8 and 9): the feature removes
  v1 as a layer, not only as a wire. Design block, spec and tickets:
  [v0.8.0](features/v0.8.0.md#feature_314-host-protocol-v1-removal).
  - Found 2026-12-01: v2 handlers still call 127 of the 178 v1 methods
    through a per-connection v1 dispatcher. About 1,950 lines of
    `src/runtime-daemon/server.ts` are v1 only, and about 1,700 are logic
    v2 depends on (trusted Run binding, lease ownership, Session admission,
    two security events). Deleting the wire alone would keep that layer.
  - v2 handlers move onto the engine services domain by domain, before the
    deletion line, while v1 keeps working. This replaces M3 items 3 and 4
    of the v2 design record, which planned to drop the cases with v1.
  - Access: each request passes the v2 table and then the v1 table, so the
    rule in force is their intersection. The two are compared per method
    and the result is written into the v2 table before the v1 check goes.
    A method whose v2 plane is wider than its v1 plane would otherwise open
    up without anyone deciding it.
  - Three dependencies the earlier list missed: v2 error reasons such as
    `revision_mismatch` are derived from v1 error data; the reverse bridge
    emits v1-shaped notifications that `host-rpc.ts` translates; the engine
    validates persisted pending inputs with the v1 `input.submit` schema.
  - Launcher: capability keys go (53 keys, 27 can trigger a replacement).
    The decision uses the build identity and the protocol revision. The
    rules that protect processes and data stay. The launcher reports the
    real reason a start failed instead of one generic `unavailable`.
  - Tests: about 60 `sdk-client.*` and `sdk-runtime*` test files build a v1
    dispatcher or client. Each is sorted before the deletion: v1 wire
    behavior goes with v1, engine behavior drives the engine, product
    behavior drives a v2 client over the memory transport of FEATURE_321.
  - Leftovers: `acquireKodaXInlineOwner`, `setKodaXRuntimeOwnerMode` and
    `enableKodaXDaemonOwner` in `src/sdk-runtime.ts` are on no published
    entry (`tests/runtime-public-entry.test.ts` asserts that) and have no
    production caller; they go with their tests. The legacy-slot redirect
    and the deprecated `profile` field exist for older Space builds that
    speak only v1; they go with v1 (owner confirmed 2026-12-01). The
    Session storage lock keeps the single writer without the redirect.
  - Access, first look (2026-12-01, a static scan, not the ticket's
    test): of the 102 v2 handlers that call v1, none has a v2 plane that
    reaches a role the called v1 method's plane does not. Restricted
    parameters are declared per method in v2 and by one global list in v1;
    the handlers that pass the listed names agree. The comparison is
    expected to come out empty or close to it. Rule for what it finds
    (owner confirmed 2026-12-01): the migration keeps today's result;
    each difference goes to the owner, and a widening is its own commit.

## 2026-11-21 FEATURE_313 Addition

- Status: Implemented on `KodaX-next-dev` 2026-11-21, unreleased; it ships with the SDK v2 work.
  Spec and landing details: "Session 的恢复状态" in `designs/sdk-v2-remote-runtime-plan.md`.
- Source: Space report item II (2026-11-21). After `actor_settlement_not_persisted`
  the Session heals in the background, but a client can only find out by
  retrying `runs.start` and reading the error. There is no Session state to read
  or subscribe to, no event when healing ends, and no limit after which healing
  counts as stuck. Issue 428 fixed the error code on the wire; this feature
  covers the rest.
- Scope:
  - A Session-level recovering state that a client can read and subscribe to,
    and an event when recovery completes or stalls.
  - A time limit in `recoverActorDurability`, after which the Session reports
    `recovery_stalled` instead of retrying silently.
- Placement: the limit and `recovery_stalled` can land on mainline now. The
  state and the event follow the SDK v2 contract on `KodaX-next-dev`, which
  already defines a quarantined Session state and `invalid_state` with a
  `reason`; mainline must not ship a second v1 shape for them.
- Owner decisions (2026-11-21):
  - The stall limit lands on mainline in the version after the coming
    release. Background repair keeps retrying after the limit, and a repaired
    store still lifts the Session fence. Only the reported code changes, to
    `recovery_stalled` in the Issue 428 `conflict` shape.
  - The state and the event wait for the next mainline sync into
    `KodaX-next-dev`. Spec them in the v2 plan before implementing.
- Owner decision revised (2026-11-21, later the same day): mainline deferred
  the stall limit, so the whole feature, the limit included, is built on
  `KodaX-next-dev` in the SDK v2 work. Mainline adds nothing. The decisions
  above still hold for the shape:
  - The limit sits in `recoverActorDurability` in `src/sdk-runtime.ts`: 10
    minutes from entering quarantine. Background repair keeps retrying after
    it, and a repaired store still lifts the fence.
  - The Session resource carries `recovery: { state, since, code }` only while
    quarantined. `state` is `recovering` or, past the limit, `stalled`. The
    session view gains a top-level `session` key, so entering quarantine,
    stalling and recovering are all view changes. Health comes from the Actor
    controller's existing `onHealthChanged`.
  - `runs.start` on a quarantined Session fails in v2 with `invalid_state`
    and reason `session_recovering` or `recovery_stalled`. v1 keeps the Issue
    428 `conflict` shape and reports `recovery_stalled` past the limit.
  - Spec: "Session 的恢复状态" in `designs/sdk-v2-remote-runtime-plan.md`.

## 2026-11-21 FEATURE_312 Addition

- Status: Implemented on `KodaX-next-dev` 2026-11-21, unreleased; it ships with the SDK v2 work. v2 `history.read` returns the
  session view's stable ids (`stableHistoryItemIds` in `session-view.ts`),
  and cursors stay bound to the conversation of the first page. Spec:
  "历史两项的落地细节" in `designs/sdk-v2-remote-runtime-plan.md`.
- Source: Space report item I, G1-G6 (2026-11-21). Product history items have
  ids scoped to a revision, so the same message gets a new id after a save, a
  compaction or a window slide. Space matches items by heuristics, cannot tell a
  gap from a deletion, and cannot resume a history stream from a position.
- Scope: history ids that stay the same for the life of a message, a persisted
  sequence number, explicit gap markers when items are missing, and removal of
  the client-side matching heuristics.
- Owner decisions (2026-11-21):
  - `history.read` item ids become the same stable ids the session view uses.
    Cursors stay bound to the conversation of the first page.
  - No persisted sequence number, no `since` resumption, no gap markers. A
    client that misses updates resubscribes, gets a full snapshot and
    deduplicates by stable id. Persisted numbering would have to be rewritten
    on every compaction, rewind and branch switch.
  - Mainline v1 is unchanged.
- Placement: this is the same layer as the SDK v2 history work on
  `KodaX-next-dev`, which has already decided parts of it differently. There
  `seq` is per subscription, a window slide is an item removal, `since`
  resumption is rejected, and history ids stay revision-scoped
  (`${sessionId}:history:${revision}:${entryIndex}` plus
  `transcriptEntryItemId`). Specify the change in the v2 contract first and
  implement it on `KodaX-next-dev`; a mainline v1 change would conflict with
  that branch and be replaced at merge.

---

## 2026-11-19 FEATURE_311 Addition

- Status: Completed 2026-11-20; shipped in `v0.7.97-beta.12`. First planned under the `v0.7.98` planning identifier. ID 311 is unused on
  both `KodaX` and `KodaX-next-dev`.
- Source: the 2026-10-26/27 first-turn token work replaced canonical text with compact text at request
  time and silently kept canonical text whenever an exact match failed. Two tool text sets and two Worker
  texts are maintained, persona/override/policy/specialist and direct root Runs never got the optimization,
  and `runs.start()` without `mode` still runs the pre-ADR-033 `system.md`.
- Owner decisions (2026-11-19): one source per role and one tool text set on every entry; every root Run
  moves to the managed Worker; `systemPromptOverride` replaces identity and style only; SDK customers no
  longer call `runKodaX`, so there is no deprecation window; eval budget authorized.
- Design block: [v0.7.97](features/v0.7.97.md#feature_311-unified-prompt-chain).

---

## 2026-11-18 FEATURE_310 Addition

- Status: Completed 2026-11-19; shipped in `v0.7.97-beta.12`. First planned under the `v0.7.98` planning identifier.
  ID 310 skips 307–309, which `KodaX-next-dev` already uses.
- Source: the SA selection was retired in 4c4c3774e (2026-10-16), but explicit SDK `'sa'`,
  config.json `'sa'`, the SA dispatch branch, `'sa'` labels and SA test fixtures remain.
  A config.json carrying `agentMode: "sa"` silently runs non-REPL Product sessions without
  Actor tools.
- Owner decisions (2026-11-18): normalize config.json `'sa'` to AMA; retire public `'sa'` the
  amaw way and remove every SA call path in this pass, not in a later release window; delete
  the FEATURE_100 golden recorder; keep the `sa-mutation-reflection` eval id.
- Design block: [v0.7.97](features/v0.7.97.md#feature_310-sa-mode-residue-removal).

---

## 2026-11-13 FEATURE_306 Addition

- Status: Completed 2026-11-13; shipped in `v0.7.97-beta.9`. First planned under the
  `v0.7.98` planning identifier. npm publication and the Space dependency bump follow.
- Source: KodaX Space F148 (Settings-based data location) and Space ADR-011. The SDK resolves
  the data root and copies it; selecting the new root, restarting the Host and deleting the
  old root stay with the embedder.
- Design block: [v0.7.97](features/v0.7.97.md#feature_306-data-root-resolver-and-copy).

---

## 2026-11-15 FEATURE_309 Addition

- Status: Completed for local `v0.8.0` development (pulled forward from `v0.8.11`). Space was verified against the SDK packed from KodaX next-dev. See the [release verification record](test-guides/v0.8.0_TEST_GUIDE.md#feature_309-legacy-memory-removal).
- Part 1, done 2026-11-27 on `KodaX-next-dev` (unreleased): automatic Skill learning removed after three evals (owner decision 2026-11-26, [ADR-085](ADR.md#adr-085-kodax-no-longer-learns-skills-on-its-own-notes-carry-learned-procedures)). Reflection keeps only `memory_reflect`, learned Skills no longer load (approved ones are copied once into user Skills), the Learning Center, `runtime.learning`, Host `learning.*` and `/learn` are gone, and the episode reviewer returns Memory only. The reviewer eval found Issues 446 and 447. [Test guide](test-guides/FEATURE_309_v0.8.11_TEST_GUIDE.md).
- Part 2: the scoped note store, read-only legacy conversion, approved Skill import and shared locks remain. KodaX removed the old controller, reviewer, tools and rollback switch. The retired inbox writer leaves historical data in place (Issue 401). Space startup and the v2 note actions passed with the retired module absent (Issue 411).
- Release gate: the public npm tarball and Git tag `v0.7.97` used governed memory. The Space/next-dev tarball with that version label used notes. On 2026-12-10 the owner approved local integration with Space using the SDK packed from KodaX next-dev ahead of a public note-default release. Root typecheck and full-suite acceptance remain open.
- Design: [v0.8.11](features/v0.8.11.md#feature_309-legacy-memory-code-deletion); decision in [ADR-076](ADR.md#adr-076-note-memory-replaces-the-governed-memory-plane).

---

## 2026-11-12 FEATURE_308 Addition

- Status: Completed 2026-11-15 on `KodaX-next-dev` (unreleased, target `v0.8.10`). Note memory is on by default; FEATURE_309 retires the original `KODAX_MEMORY_NOTES=0` rollback. Phase 5 `session_search` was not needed.
- Source: owner decisions of 2026-11-12 (skill learning redesigned together; inferred memories stay `candidate` until corroborated or approved; F275 interventions evaluated as an arm; one-time converter). The design record was retired into [ADR-076](ADR.md#adr-076-note-memory-replaces-the-governed-memory-plane), [HLD §10](HLD.md#10-note-memory), [DD §14](DD.md#14-note-memory), Issue 411 and the [test guide](test-guides/FEATURE_308_v0.8.10_TEST_GUIDE.md).
- Scope: one markdown file per memory, a small injected index, an explicit `memory` tool, gated reflection over bounded raw evidence after each root run, and learned procedures proposed to the Learning Center as `ready` skills (removed by FEATURE_309, ADR-085). Eval-gated per `benchmark/EVAL_GUIDELINES.md`.
- Design: [v0.8.10](features/v0.8.10.md#feature_308-memory-and-skill-learning-redesign).

---

## 2026-11-12 FEATURE_307 Addition

- Status: Completed on `KodaX-next-dev` 2026-11-24, unreleased. First version `de105cf26`; hardening R1–R6 done.
- Scope: `/side` and `/btw` open a private side Session seeded with a one-time snapshot of the parent's committed history. The side agent may read, and may send one explicit message back to the parent through `send_to_parent`. A message to a running parent is consumed at the next safe point. A message to an idle parent is left as a note, or starts a parent Run when the user asked for it (`wake`).
- Decisions: `wake` is kept without an extra approval step; the Host reports the request truthfully and both sides show a receipt. The side chat does not inherit the parent's prompt cache; shared prefix is a conditional fallback decided after measurement.
- Decisions: ADR-081. Design: HLD §8 and DD §10 "Side chat". Open gaps: KNOWN_ISSUES Issue 455.
- Test guide: [FEATURE_307](test-guides/FEATURE_307_v0.7.97_TEST_GUIDE.md).
- Design: [v0.7.97](features/v0.7.97.md#feature_307-private-side-chat-with-selective-delivery-to-the-parent-session).

---

## 2026-11-10 FEATURE_305 Addition

- Status: Completed 2026-11-11 and shipped in `v0.7.97-beta.6`; first planned under the
  `v0.7.98` planning identifier.
- Source: Issues 405–407 from the KodaX Space 0.1.47-alpha.5 + CLI 0.7.97-beta.4 report.
  Decision record: ADR-075 (Accepted). Design record retired in `v0.8.0-alpha.1` (see Git history).
- Review decisions: keep the `default` slot name; import only Session-scoped permission
  grants; remove the Host-location `profile` SDK option and `daemon --profile` now, with
  explicit errors and migration docs that ship in the npm package; keep the
  `identity.profile` wire field (`default`) for clients since v0.7.66.
- Design block: [v0.7.97](features/v0.7.97.md#feature_305-one-host-per-kodax_home).

---

## 2026-11-04 FEATURE_303 and FEATURE_304 Addition

- Status: first targeted at the `v0.7.98` planning identifier. FEATURE_303 and FEATURE_304 completed 2026-11-05 and shipped
  early in `v0.7.97-beta.5` through the `KodaX-next-dev` integration.
- Source: WP6 and WP7 of the SDK foundation hardening plan (`docs/designs/sdk-foundation-hardening-plan-2026-11-04.md`, retired to Git history).
  The plan's Phase 1 defects are Issues 378-381.
- FEATURE_303: proxy and private CA support. The spike found that Node 22 and 24 honor
  `NODE_USE_ENV_PROXY` for `fetch`, `http`/`https` and both model SDKs; `ws` needs the global
  agent; `NODE_EXTRA_CA_CERTS` already works. The Bun binary proxies `fetch` and both SDKs by
  default. Decision: the Node floor stays `>=20`.
- FEATURE_304: `ask` result for extension `tool:before`. Decision record: ADR-071 (Accepted).
  It does not wait for Space's callers.
- Design: [v0.7.97](features/v0.7.97.md#feature_303-proxy-and-private-ca-support).

---

## 2026-09-23 FEATURE_300 Addition

- Status: **Planned for `v1.0.2`** (moved from `v0.8.5` on 2026-12-24; previously moved from `v0.7.99` on 2026-12-10; includes auditing macOS home-directory TCC permission popups); implementation has not started.
- Category / Priority: Refactor / Medium.
- Design: [Git Execution Consolidation with Shared macOS Preflight](features/v0.7.99.md#feature_300-git-execution-consolidation-with-shared-macos-preflight).
- Scope: coding owns ordinary `runGit` / `runGitSync`; agent shares only the
  macOS platform check and preserves synchronous memory identity rules. Space
  large-output handling and worktree governance retain their dedicated executors.
  Lock existing behavior with tests before migrating callers in batches.
- This future consolidation is separate from the current macOS popup fix;
  arbitrary Bash/PTY execution, package versions and current release state are unchanged.

---

## 2026-07-12 Reviewed-Out Feature Records

| ID | Previous target | Decision | Design record |
|---|---|---|---|
| `244` | `v0.7.75` | Shelved; reopen only through F265's measured cold-module hot-path gate. | [v0.7.75](features/v0.7.75.md#2026-07-12-roadmap-review) |
| `231` | `v0.7.75` | Cross-process Workflow replay deferred out of active `v0.7.x`. | [v0.7.75](features/v0.7.75.md#2026-07-12-roadmap-review) |
| `235` | `v0.7.75` | Removed; current approval/save/revise lifecycle is sufficient without a Workflow Loop. | [v0.7.75](features/v0.7.75.md#2026-07-12-roadmap-review) |
| `238` | `v0.7.80` | Cancelled; Workflow remains execution-only, while Skills carry learned methods and Extensions remain explicitly authored. | [v0.7.80](features/v0.7.80.md#2026-07-12-roadmap-review) |
| `232` | `v0.7.85` | Removed as already absorbed by F246 pipeline + same-session reuse. | [v0.7.85](features/v0.7.85.md#2026-07-12-roadmap-review) |
| `108` | `v0.7.95` | Removed; local learning belongs in Skills/Extensions and global prompt work stays engineering-led. | [v0.7.95](features/v0.7.95.md#2026-07-12-roadmap-review) |

---

## 阅读说明

- `FEATURE_LIST.md` 是活跃索引，不再承载长篇立项正文。
- 每个活跃 feature 在本表只保留：ID、标题、类别、优先级、目标版本、设计入口。
- 活跃项必须有明确版本和设计入口；`TBD` / parking-lot / 用户需求未成熟的项不进主表。
- archive cutoff 之前的已完成、取消、吸收、搁置项归档到 [FEATURES_ARCHIVED.md](FEATURES_ARCHIVED.md)；cutoff 之后的近期完成项暂留本表以便发布审计。
- 新 feature 进入本表前，应先确认是否已有相同目标、是否可被现有 feature 吸收、是否需要单独设计文档。
- Feature 在实现与功能验收完成后、正式发布前移到“已完成 Feature”；版本是否发布由 Current released version、[CHANGELOG.md](../CHANGELOG.md)、Git tag、GitHub Release 与 npm 独立记录。越过 archive cutoff 后再归档。
- Emergency patch absorption: Session Scratch Directory / `KODAX_SESSION_TMP` is tracked as a `FEATURE_071` workspace-discipline extension, not as a new active feature ID. The patch gives each session a repo-local `.agent/tmp/sessions/<session-id>/` scratch path and keeps temporary helper files out of shared roots.

---

## 已完成 Feature

| ID | Title | Version | Design | Notes |
|---|---|---|---|---|
| `347` | Embedded Host Context Streamlining, Unified Run-Start Ephemeral Projection & Budget Wrap-Up Hardening | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_347-embedded-host-context-streamlining-unified-run-start-ephemeral-projection--budget-wrap-up-hardening), [ADR-112](ADR.md#adr-112-capability-gated-agent-prompt-surface-and-ephemeral-per-run-reference-context-protocol-v2-rev-10), and [Addition](#2027-01-01-feature_347-addition) | Completed 2027-01-01 (`E01`–`E05` + dual-axis `code-review`, `d8a16ddde..dbbe0ffc6`). `kodaxGuidance: 'omit'` boundary hygiene + empty-catalog `skill` tool hiding, deterministic structural fencing + shared group/envelope trust headers, unified Run-start `prompt.ephemeral` projection + budget telemetry + ACP fallback, `wrapUpOnLastIter` + `maxProviderAttempts` `tool_choice: 'none'` 400 fallback fix (guarded against reasoning rejections), `ClientSessionPolicy.prompt` narrowing + SDK docs sync, and P6 relocation + `S-Lite` 503c `SKILL_CATALOG_INSTRUCTIONS` (48/48 vs 48/48 blind L2 eval parity across 6 models / 4 families). |
| `346` | Interrupted Tool-Call Honesty & Crash-Safe Recovery (`arXiv:2612.46686`) | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_346-interrupted-tool-call-honesty--crash-safe-recovery-arxiv261246686), [ADR-115](ADR.md#adr-115-tell-only-what-you-know--interrupted-tool-call-honesty-retaining-orphans-and-decoupled-turn-cancellation), and [Addition](#2027-01-01-feature_346-addition) | Completed 2027-01-01 (`H01`–`H06` + 3 rounds `/interrogate` + dual-axis reviews + `/deslop`, `bc18e8ced..dd58a9384`). 1A orphan retain+synthesize, 2A tiered cancel grace (3000ms `bash` / 750ms default), `stopTurn` decoupling, `EDIT_INT` LSP/DLP honesty, `PAR_INT` sibling preservation, remote MCP/A2A honesty, 0ms `execution-facts` WAL recovery, 5-way projection parity, ACP failure classification, compaction retention, and POSIX `SIGHUP`. |
| `345` | Capability-Gated Agent Prompt Surface & Ephemeral Per-Run Reference Context (`kodax/2` rev 10) | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_345-capability-gated-agent-prompt-surface--ephemeral-per-run-reference-context-protocol-v2-rev-10) and [Addition](#2026-12-19-feature_345-addition) | Completed 2026-12-19 (`T01`–`T04` + `8ba15de7a` + `34e5934a1`). Tool-capability-gated Worker/permission prompts (with Script leaf unwrapping), zero-config `git-context`/`project-snapshot` gating (`AGENTS.md` kept `projectRoot`-scoped), and Host protocol v2 revision 10 per-Run `input.submit({ prompt: { ephemeral } })` via `ephemeralSuffix` stripped from `pending-inputs`, `run.recover`, `replayOptions`, and child Agents. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_345-capability-gated-agent-prompt-surface--ephemeral-per-run-reference-context-rev-10) |
| `344` | Exact Runtime Skill Resolution & Conditional Managed Admission (`kodax/2` rev 9) | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_344-exact-runtime-skill-resolution--conditional-managed-admission-protocol-v2-rev-9) and [Addition](#2026-12-16-feature_344-addition) | Completed 2026-12-16 (`S01`–`S04` + `a5255f38a` + `fe739a75e`). Host protocol v2 revision 9 read-only `skill.resolve` + conditional pure-data `input.submit({ skill })`, provenance-verified addressing, shadowing bypass, single-read length-prefixed revision, scoped discovery incompleteness, and full `v0.7.94` compatibility. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_344-exact-runtime-skill-resolution--conditional-managed-admission-rev-9) |
| `343` | Language-Neutral Host Protocol Contract & Cross-Language Conformance Fixtures | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_343-language-neutral-host-protocol-contract--cross-language-conformance-fixtures) and [Addition](#2026-12-14-feature_343-addition) | Completed 2026-12-14 (C01–C02). Host protocol v2 revision 8 now has a language-neutral JSON contract, executable fixtures and a [behavioral spec](../public_docs/sdk/host-protocol-spec.md). |
| `342` | Multimodal Host Tool Results (`blobId` + `.media` Pinning + Visual Retention, Protocol v2 rev 8) | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_342-multimodal-host-tool-results-blobid--media-pinning--visual-retention-protocol-v2-rev-8) and [Addition](#2026-12-14-feature_342-addition) | Completed 2026-12-14 (M01–M03). Validate and pin tool images before projection, with optional rolling retention. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_342-multimodal-host-tool-results) |
| `341` | Shared Host Stdio Bridge (`kodax host connect --stdio`) | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_341-shared-host-stdio-bridge-kodax-host-connect---stdio) and [Addition](#2026-12-14-feature_341-addition) | Completed 2026-12-14 (B01–B03). Connect stdio clients to the shared Host without exposing IPC credentials or stopping it on disconnect. |
| `333` | REPL Interaction and Visual Unification | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_333-repl-interaction-and-visual-unification) and [Addition](#2026-12-06-feature_333-addition) | Implemented 2026-12-06 (`681a16933`, `fce4e5cff`; absorbs remaining dead UI deletion from `225`, finalized in `93a8fcc0c`); re-verified 2026-12-13 (`packages/repl` + `tests/ui` 296/296 files, fullscreen & inline `--f333-only` PTY 17/17 each); 5 manual checks enter `v0.8.0` release verification. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_333-v080-test-guide--repl-interaction-and-visual-unification) |
| `340` | First-Class ACP Server Capabilities, Session Persistence, and Multi-Host Integration | `v0.8.0` (unreleased) | [v0.8.0](features/v0.8.0.md#feature_340-first-class-acp-server-capabilities-session-persistence-and-multi-host-integration) | Completed 2026-12-12. Stable sessions and bounded replay, per-session MCP and skills, model and reasoning controls, standing instructions, image input and native compaction. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_340-acp-session-persistence-and-editor-integration) |
| `262` | npm 12 Install-Time Security + Automatic GitHub OIDC Trusted Publishing | `v0.8.0` (unreleased) | [v0.9.0](features/v0.9.0.md#feature_262-npm-12-install-time-security--trusted-publishing-migration) | Completed in repo (2026-12-11): root `allowScripts` deny policy, `npm ci --ignore-scripts` across CI/Release, `tests/supply-chain-security.test.mjs`, Node 24 + `npm@12` consumer gate, and automatic `publish-npm` OIDC job in `release.yml` reusing `scripts/release.mjs --provenance` with idempotent check & `npm audit signatures` readback. External maintainer prerequisite: one-time `npmjs.com` Trusted Publisher setup for `icetomoyo/KodaX` (`release.yml`). [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_262-npm-12-install-time-security-and-oidc-trusted-publishing) |
| `322` | Host Package, Engine File Split, Last Cycle Removal & SDK Surface Cleanup | `v0.8.0` (unreleased) | [Design](features/v0.8.0.md#feature_322-host-package-engine-file-split-and-sdk-surface-cleanup) | H01–H05 complete. Host owns the engine and headless services. CI checks workspace isolation, cycles and SDK exports. [Acceptance](test-guides/v0.8.0_TEST_GUIDE.md#feature_322-host-package-and-sdk-surfaces) |
| `324` | TUI v2 Interface | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_324-tui-v2-interface) and [Addition](#2026-12-03-feature_324-addition) | Completed on `KodaX-next-dev` (2026-12-05, U01–U19); promoted to Completed 2026-12-10; remaining interaction/visual defects tracked in `FEATURE_333` |
| `323` | Session Wake, Background Notifications, Monitor, Schedules and Cross-Session Messages | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_323-session-wake-background-notifications-monitor-schedules-and-cross-session-messages) and [Addition](#2026-12-02-feature_323-addition) | Completed on `KodaX-next-dev` (2026-12-03, W1–W7, ADR-096); absorbs `FEATURE_279`; manual release checklist enters `v0.8.0` verification |
| `321` | Host Library with Memory and Stdio Transports | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_321-host-library-with-memory-and-stdio-transports) and [Addition](#2026-12-01-feature_321-addition) | Completed on `KodaX-next-dev` (2026-12-02, ADR-094): `createKodaXHost`, `spawnKodaXHostClient`, `kodax host serve --stdio` |
| `309` | Legacy Memory Code Deletion | `v0.8.0` (unreleased) | [Design](features/v0.8.11.md#feature_309-legacy-memory-code-deletion) | Space consumes the SDK packed from KodaX next-dev. [Acceptance evidence and open release checks](test-guides/v0.8.0_TEST_GUIDE.md#feature_309-legacy-memory-removal). |
| `319` | MCP Tool Call Progress and Protocol Hardening | `v0.8.0` (unreleased) | [Design](features/v0.8.0.md#feature_319-mcp-tool-call-progress-and-protocol-hardening) | Completed 2026-12-10, ADR-110, revision 7. [Test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_319-mcp-progress-and-resource-reads) |
| `316` | Prompt Cache Warming | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_312-313-316-sdk-v2-foundations-completed) and [Addition](#2026-11-23-feature_316-addition) | Completed on `KodaX-next-dev` (2026-11-23): `cacheWarming: off\|run\|idle` during long waits |
| `314` | Host Protocol v1 Removal | `v0.8.0-alpha.1` (published 2026-12-17) | [v0.8.0](features/v0.8.0.md#feature_314-host-protocol-v1-removal) and [Addition](#2026-11-22-feature_314-addition) | Completed (2026-12-10, ADR-094, T01–T15 done): v2 handlers call the engine directly; v1 protocol, dispatcher, client, capability keys, `runtime-daemon-schema.json`, v1 SDK entries, `createKodaXArtifactPort`, pre-v2 fallback, hidden `kodax daemon` alias, and legacy `kodax -s` management forms removed; v2 design records closed |
| `313` | Queryable Session Recovery State | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_312-313-316-sdk-v2-foundations-completed) and [Addition](#2026-11-21-feature_313-addition) | Completed on `KodaX-next-dev` (2026-11-21): quarantined Session recovery state, 10-minute `recovery_stalled` limit, view push |
| `312` | Stable Product History Identity | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_312-313-316-sdk-v2-foundations-completed) and [Addition](#2026-11-21-feature_312-addition) | Completed on `KodaX-next-dev` (2026-11-21): v2 `history.read` returns session-view stable IDs with conversation-bound cursors |
| `298` | Product Host and Client Contract Simplification | `v0.7.97` | [v0.7.97](features/v0.7.97.md#feature-298) | Closed (2026-12-10): T01–T56 shipped across `v0.7.97-alpha.3`–`v0.7.97`; v1 wire surface subsequently retired in `FEATURE_314` (`0.8.0-alpha.1`) |
| `339` | Script Cell Guest-Only Deadline and Session-Scoped Foreground Bash Timeout Ceiling | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_339-script-cell-guest-only-deadline-and-session-scoped-foreground-bash-timeout-ceiling) and [Addition](#2026-12-09-feature_339-addition) | Completed (2026-12-09, ADR-109, rides protocol v2 revision 7, S01–S03 + dual-axis code-review fixes); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_339-v080-test-guide--script-cell-guest-only-deadline-and-session-scoped-foreground-bash-timeout-ceiling) |
| `338` | Native Video Input for Multimodal Providers | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_338-native-video-input-for-multimodal-providers) and [Addition](#2026-12-09-feature_338-addition) | Completed (2026-12-09, ADR-108, zero protocol revision bump, MV01–MV05 + dual-axis code-review fixes); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_338-v080-test-guide--native-video-input-for-multimodal-providers) |
| `337` | Host v2 Subagent Identity, Long-Running Host Tool Cancellation, Run Budgets, and Web Fetch Policy Hardening | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_337-host-v2-subagent-identity-long-running-host-tool-cancellation-run-budgets-and-web-fetch-policy-hardening) and [Addition](#2026-12-08-feature_337-addition) | Completed (2026-12-08, ADR-107, protocol v2 revision 7, K01–K06 + dual-axis code-review fixes); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_337-v080-test-guide--host-v2-subagent-identity-long-running-host-tool-cancellation-run-budgets-and-web-fetch-policy-hardening) |
| `335` | Cross-Scene Taste Elevation | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_335-cross-scene-taste-elevation) and [Addition](#2026-12-07-feature_335-addition) | Completed (2026-12-07, ADR-106, zero protocol bump, T01–T08 + code-review fixes, 24-cell 3-family pilot blinded eval `recommend-ship` 18/24 wins / 12:2 material); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_335-v080-test-guide--cross-scene-taste-elevation) |
| `334` | Deferred Tool Loading and Host Tool Call Correlation | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_334-deferred-tool-loading-and-host-tool-call-correlation) and [Addition](#2026-12-06-feature_334-addition) | Completed (2026-12-06, ADR-105, rides protocol v2 revision 6, D01–D07 with `r4` 540-cell eval); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_334-v080-test-guide--deferred-tool-loading-and-host-tool-call-correlation) |
| `332` | Auto Review Sees the Tool's Resolved Target (`describeForReview`) | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_332-auto-review-sees-the-tools-resolved-target-describeforreview) and [Addition](#2026-12-06-feature_332-addition) | Completed (2026-12-06, ADR-103, protocol v2 revision 6, with Issues 473–475); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_332-v080-test-guide--auto-review-sees-the-tools-resolved-target) |
| `330` | Orthogonal Code Mode (`toolMode`), Script Structured Projection & Host `run.startTool('script_exec')` | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_330-orthogonal-code-mode-toolmode-script-structured-projection--host-runstarttoolscript_exec) and [Addition](#2026-12-05-feature_330-addition) | Completed (2026-12-06, ADR-101, protocol v2 revision 5, C1–C6 with a blinded cross-model eval); [test guide](test-guides/v0.8.0_TEST_GUIDE.md) |
| `331` | Tool Result Ends the Run (`endRun`) | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_331-tool-result-ends-the-run-endrun) and [Addition](#2026-12-05-feature_331-addition) | Completed (2026-12-05, ADR-102, `host_tool` part rides protocol rev 5); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_331-v080-test-guide--tool-result-ends-the-run-endrun) |
| `329` | Embedded Host Extension `tool:after`, Meta-Tool Session Policy & `provider.verify` | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_329-embedded-host-extension-toolafter-meta-tool-session-policy--providerverify) and [Addition](#2026-12-05-feature_329-addition) | Completed (2026-12-05, ADR-100, protocol rev 4, E1–E5); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_329-v080-test-guide--embedded-host-extension-toolafter-meta-tool-session-policy--providerverify) |
| `328` | Tool Runtime Security Hardening, Read-Path Guard & Bash Spool Parity | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_328-tool-runtime-security-hardening-read-path-guard--bash-spool-parity) and [Addition](#2026-12-05-feature_328-addition) | Completed (2026-12-05, ADR-100, S1–S4); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_328-v080-test-guide--tool-runtime-security-hardening-read-path-guard--bash-spool-parity) |
| `327` | Session Read-Only Roots, Temporary Session Visibility, and ADR-091 Top-Level Policy Tightening | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_327-session-read-only-roots-temporary-session-visibility-and-adr-091-top-level-policy-tightening) and [Addition](#2026-12-05-feature_327-addition) | Completed (2026-12-05, ADR-099 / ADR-091 amendment, R1–R5); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_327-v080-test-guide--session-read-only-roots-temporary-session-visibility-and-adr-091-top-level-policy-tightening) |
| `326` | Run-Level Pause/Resume and Handoff Interaction | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_326-run-level-pauseresume-and-handoff-interaction) and [Addition](#2026-12-04-feature_326-addition) | Completed (2026-12-04, ADR-098, protocol rev 3, H1–H6); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_326-v080-test-guide--run-level-pauseresume-and-handoff-interaction) |
| `325` | Rolling Image Retention | `v0.8.0` (on `KodaX-next-dev`, unreleased) | [v0.8.0](features/v0.8.0.md#feature_325-rolling-image-retention) and [Addition](#2026-12-04-feature_325-addition) | Completed (2026-12-04, ADR-098, R1–R3); [test guide](test-guides/v0.8.0_TEST_GUIDE.md#feature_325-v080-test-guide--rolling-image-retention) |
| `320` | Temporal Artifact Evidence for GIF, Animated WebP and Video | `v0.7.97-rc.3` | [v0.7.97](features/v0.7.97.md#feature_320-temporal-artifact-evidence-for-gif-animated-webp-and-video) | `artifact_open` reports GIF, animated WebP and MP4/MOV/WebM timelines; temporal `artifact_capture` returns PNG samples at actual seconds. GIF and WebP decode in the prepared Chromium (`ImageDecoder`); video uses the host's absolute `ffmpegExecutable` and stays unverified without it. Coverage is always `sampled`; render and static capture return `temporal-capture-required`; video may be up to 1 GiB, hashed by streaming. Prompt eval (66 calls, blind-reviewed) recommended ship after the first skill wording was rejected. |
| `318` | CLI, REPL Command, Help and Health Redesign | `v0.7.97` (on `KodaX-next-dev`, unreleased) | [v0.7.97](features/v0.7.97.md#feature_318-cli-repl-command-help-and-health-redesign) | `kodax daemon` becomes `kodax host` (hidden alias removed in `v0.8.0-alpha.1` with FEATURE_314 T15); the Commander tree is the one command table for help, completion and docs; CLI, REPL `/status` and `kodax doctor` share one health model; result commands print text and take `--json`; usage errors exit 2. Manual eval recommended ship (ADR-082). [Test guide](test-guides/FEATURE_318_v0.7.97_TEST_GUIDE.md). |
| `307` | Private Side Chat with Selective Delivery to the Parent Session | `v0.7.97` (on `KodaX-next-dev`, unreleased) | [v0.7.97](features/v0.7.97.md#feature_307-private-side-chat-with-selective-delivery-to-the-parent-session) | `/side` (`/btw`) opens a separate side Session from a snapshot of the parent's committed history; it can read and send letters to the parent with `send_to_parent`, optionally waking an idle parent; `/side end` deletes it (ADR-081). Gaps in Issue 455. [Test guide](test-guides/FEATURE_307_v0.7.97_TEST_GUIDE.md). |
| `317` | RepoIntel Phase 0 — Honest Default Surface | `v0.7.97-rc.2` | [v0.7.97](features/v0.7.97.md#feature_317-repointel-phase-0--honest-default-surface) | Default `auto` offers `repo_overview`, `changed_scope` and `changed_diff`; the semantic tools, module/impact injection and the background index build need explicit `full` or `light`, and routing signals come from git changes. Output reports omitted items, not-found names and warming/unavailable indexes instead of placeholders. Storage moves to `<config home>/repo-intelligence`; `target_path` must stay in the workspace. Prompt eval (82 calls, blind-reviewed) recommended ship; `npm run bench:repo-intel-truth` holds the old-engine baseline. KNOWN_ISSUES #133 closed. |
| `311` | Unified Prompt Chain | `v0.7.97` (shipped in `v0.7.97-beta.12`) | [v0.7.97](features/v0.7.97.md#feature_311-unified-prompt-chain) | Every root Run uses the managed Worker and every entry sends one tool text: the request-time projection, the canonical Worker and tool texts, the direct root engine and `system.md` are deleted. `runs.start({ mode: 'coding' })` is ignored with a warning; the leaf executor stays internal for child Agents. `tests/f311-entry-matrix.test.ts` pins every entry; ADR "Every root Run uses one Worker and one tool text" records it. |
| `310` | SA Mode Residue Removal | `v0.7.97` (shipped in `v0.7.97-beta.12`) | [v0.7.97](features/v0.7.97.md#feature_310-sa-mode-residue-removal) | Public and config.json `agentMode: 'sa'` normalize the way `amaw` did: managed entries run AMA, `runKodaX` and `runs.start` without a mode treat it as unset, and persisted `'sa'` records stay readable. The SA dispatch branch, Direct Path overlay, `'sa'` labels and the FEATURE_100 golden recorder are gone; ADR "SA mode is retired from every caller" records it. The `sa-mutation-reflection` eval id keeps its name. |
| `308` | Memory and Skill-Learning Redesign | `v0.8.10` (on `KodaX-next-dev`, unreleased) | [v0.8.10](features/v0.8.10.md#feature_308-memory-and-skill-learning-redesign) | Note memory replaces the governed memory plane and is on by default (ADR-076): one markdown file per note, a `MEMORY.md` index read by the model, the `memory` tool with exact-quote authorization, inferred notes kept as candidates, reflection after each root run (10 calls a day), and a reminder after a failed tool batch. Reflection proposed `ready` skills until FEATURE_309 removed automatic Skill learning (ADR-085). FEATURE_309 removed the original rollback. [Test guide](test-guides/FEATURE_308_v0.8.10_TEST_GUIDE.md). |
| `306` | Data Root Resolver and Copy | `v0.7.97` (shipped in `v0.7.97-beta.9`) | [v0.7.97](features/v0.7.97.md#feature_306-data-root-resolver-and-copy) | `resolveKodaXHome` resolves the data root without touching `process.env` and ignores a relative `KODAX_HOME` with a warning; `copyKodaXDataRoot` copies a data root into an empty target under an incomplete marker, skips per-Host state, refuses a running Host and rebases absolute paths in `.json` / `.jsonl`. Source: Space F148 / ADR-011; the Space dependency bump follows the release. |
| `305` | One Host per KODAX_HOME | `v0.7.97` (shipped in `v0.7.97-beta.6`) | [v0.7.97](features/v0.7.97.md#feature_305-one-host-per-kodax_home) | One Host serves each `KODAX_HOME`; the Host-location `profile` SDK option and `--profile` CLI flag are removed with `runtime_host_migration_required` errors (ADR-075). Legacy-slot Hosts are found through the storage-owner redirect and profile-split Session state merges once (Issue 407); the Space dependency bump follows the release. |
| `304` | Ask Result for Extension Tool Policy | `v0.7.97` (shipped in `v0.7.97-beta.5`) | [v0.7.97](features/v0.7.97.md#feature_304-ask-result-for-extension-tool-policy) | Extension `tool:before` may return `{ decision: 'ask', reason }`; block wins over ask. The Host raises an allow-once-only permission request with the reason in every mode, including Full Access and granted calls; a Host without `requestToolApproval` blocks. Capability `toolHookAsk: { version: 1 }` on embedded and daemon. The official sandbox asks for recursive and out-of-workspace deletes. |
| `303` | Proxy and Private CA Support | `v0.7.97` (shipped in `v0.7.97-beta.5`) | [v0.7.97](features/v0.7.97.md#feature_303-proxy-and-private-ca-support) | The Responses WebSocket follows `HTTP(S)_PROXY` and `NO_PROXY` on Node 22.21+/24.5+ with `NODE_USE_ENV_PROXY=1` and on the Bun binary; the Host warns as `runtime:network` when a proxy variable would be bypassed. Node floor stays `>=20`. Verified on Node 22.23.1 and Bun 1.4.4 with a local proxy and private CA. |
| `302` | Independent LLM Provider Parity | `v0.7.97` (shipped in `v0.7.97-alpha.12`) | [v0.7.97](features/v0.7.97.md#feature_302-independent-llm-provider-parity) | T01–T12/H/I accepted offline with paired Space; J Root/design local main integration and post-merge gates passed. Space remains independent; live accounts/platform installers unverified. |
| `301` | Managed Artifact SDK and PPT Review Loop | Initial implementation in `v0.7.97-alpha.4`; unified Artifact SDK additions released in `v0.7.97-alpha.5` | [v0.7.97](features/v0.7.97.md#feature_301-managed-artifact-sdk-and-ppt-review-loop) | Optional SDK in the single main npm package, with a private source workspace, nine operations and shared Host execution; PPTX authoring/limited edits, PDF/image/SVG evidence, candidate DOCX and local HTML/SMIL capture. Native Office fidelity and full natural-task model repair/re-review/delivery remain unverified; [current support](ARTIFACT_SDK.md). |
| `299` | Unified Stop, Full Access and Extension Execution Contracts | `v0.7.96` (release pending) | [v0.7.96](features/v0.7.96.md#feature_299-unified-stop-full-access-and-extension-execution-contracts) | Implements legacy large metadata paging, Full Access policy provenance, lock-independent Session Stop, CLI/ACP convergence and managed extension execution with reload isolation. |
| `297` | Codex-Aligned Permission Profiles, Sandbox Escalation, and Exec Policy | `v0.7.96-alpha.5` | [v0.7.96](features/v0.7.96.md#feature_297-codex-aligned-permission-profiles-sandbox-escalation-and-exec-policy) | Makes sandbox completion authoritative, moves Edits/Auto decisions to an exact host boundary, adds Full Access and JSONC Exec Policy, removes Auto[RULES]/envPass/global-Git blocking, and preserves a single no-replay host retry. |
| `295` | Separate Trusted Text Mutation from Native Shell Containment | `v0.7.96-alpha.1`; alpha.6 concurrency completion | [v0.7.96](features/v0.7.96.md#feature_295-separate-trusted-text-mutation-from-native-shell-containment) | Splits trusted text transactions from platform shell containment; Issue 326/ADR-070 removes command-lifetime/global/target admission locks, uses protocol 10 + setup generation 10 (with generation 8 retained only as the legacy-migration proof), stable capability SIDs, setup-owned broad roots that are verify-only during ordinary admission, protected two-phase synchronous setup with no overlapping helper, cold interactive startup self-healing through the setup-only boundary, additive command-root convergence, unsupported Windows per-command `denyRead` rejection before target start, independent command Jobs/pipes, OS-arbitrated exact-authority brokers, and a real dual-Runtime overlap gate. |
| `296` | Capacity-Debt Tool Result Admission and Bounded Context Recovery | `v0.7.96-alpha.1` | [v0.7.96](features/v0.7.96.md#feature_296-capacity-debt-tool-result-admission-and-bounded-context-recovery) | Replaces the local tool-result capacity hard gate with capacity-debt admission, a bounded recovery ladder, floor-bounded output reserve, paged oversized-input degradation, and `context_capacity` terminal classification (ADR-067). |
| `294` | Host Tools First-Class Visibility | `v0.7.89` | [v0.7.89](features/v0.7.89.md#feature_294--host-tools-first-class-visibility-2026-08-16) | Materializes leased Host Tools as run-scoped model tools, adds cache-stable host capability context, conservative plan-mode metadata, registry-first dispatch, revoke/collision hardening, and exact A2A `host:` authorization. |
| `293` | Resilient Zero-Service Web Search Fallback | `v0.7.89` | [v0.7.89](features/v0.7.89.md#feature_293-resilient-zero-service-web-search-fallback) | Adds the bounded DuckDuckGo HTML → Bing RSS → Bing HTML zero-service fallback, truthful failure diagnostics and freshness metadata, normalized deduplicated locators, isolated custom endpoints, and removal of the invalid `provider_id` contract. |
| `292` | Natural-Language-First Memory Management | `v0.7.85` | [v0.7.85](features/v0.7.85.md#feature_292-natural-language-first-memory-management) | Makes ordinary remember, recall, correction, and forgetting conversational and immediate; reserves decisions for exceptional cases, keeps slash commands as an advanced escape hatch, and exposes the same governed operations through the experimental SDK. |
| `291` | Session-Scoped Runtime Event Journals | `v0.7.85` | [v0.7.85](features/v0.7.85.md#feature_291-session-scoped-runtime-event-journals) | Replaces the Runtime-global event sequence lock with independent Session journals/cursors, scopes the breaking SDK replay API, negotiates the daemon contract, and binds each A2A Task to one Runtime Session. |
| `290` | Memory Lesson and Verdict Production + failedWithLesson Admission | `v0.7.85` | [v0.7.85](features/v0.7.85.md#feature_290-memory-lesson-and-verdict-production--failedwithlesson-admission) | Ships the governed lesson/verdict production path, bounded review admission, and failedWithLesson safety gates with the accompanying human regression guide. |
| `289` | Memory Review Drain Reliability + Pipeline Observability | `v0.7.85` | [v0.7.85](features/v0.7.85.md#feature_289-memory-review-drain-reliability--pipeline-observability) | Ships bounded startup/turn-end review draining, observable pipeline health, backlog recovery, and the accompanying human regression guide. |
| `286` | Explicit Shell Environment Passthrough | `v0.7.79` (superseded by F297) | [v0.7.79](features/v0.7.79.md#feature_286-explicit-shell-environment-passthrough) | Historical exact-name passthrough design; F297 now inherits the host environment except fixed execution-control variables and treats `sandbox.envPass` as inert migration input. |
| `284` | Qwen 3.8 Max Token Plan Model Refresh | `v0.7.79` candidate | [v0.7.79](features/v0.7.79.md#feature_284-qwen-38-max-token-plan-model-refresh) | Makes `qwen3.8-max` the default production ID, retains Preview selection, and aligns Qwen 3.8 context/output/reasoning/image metadata. |
| `281` | Explicit A2A Network Authorization | `v0.7.79` candidate | [v0.7.79](features/v0.7.79.md#feature_281-explicit-a2a-network-authorization) | Adds independent persisted private-address and non-loopback plaintext-HTTP permissions across config, CLI discovery/call, Runtime reconciliation, registration fingerprints, and execution. Exact loopback HTTP remains implicit; all broader authority remains default deny. |
| `277` | Intent-Aligned Auto[LLM] Permissions and Optional ASRT Containment (superseded by FEATURE_297) | `v0.7.78` | [v0.7.78](features/v0.7.78.md#feature_277-intent-aligned-autollm-permissions-and-optional-asrt-containment) | Historical shipped behavior. FEATURE_297 replaces its permission-before-sandbox and Auto[RULES] fallback contracts with sandbox-first routing and host-boundary review. |
| `276` | Complete First-Run Setup and Split-Configuration Onboarding | `v0.7.78` | [v0.7.78](features/v0.7.78.md#feature_276-complete-first-run-setup-and-split-configuration-onboarding) | Shipped with create-only split configuration, shared writer fencing, built-process setup coverage, and sandbox preparation guidance. |
| `263` | Evidence-Gated Background Skill Learning Loop | `v0.7.78` | [v0.7.78](features/v0.7.78.md#feature_263-evidence-gated-background-skill-learning-loop) | Shipped with the explicitly authorized paid semantic evaluation recorded as version-level release evidence. |
| `275` | Governed Event-Triggered Memory Intervention | `v0.7.77` | [v0.7.77](features/v0.7.77.md#feature_275-governed-event-triggered-memory-intervention) | Sparse foreground intervention after tool failure, verification failure, or committed compaction; F228 remains the durable authority and semantic selection remains an explicit in-process host option. Frozen paid evaluation and blind review produced the joint `SHIP` decision. |
| `274` | Pattern-Aware Adaptive AMA and Sidecar Quality Alignment | `v0.7.77` | [v0.7.77](features/v0.7.77.md#feature_274-pattern-aware-adaptive-ama-and-sidecar-quality-alignment) | One shared six-pattern catalog, optional validated `quality_strategy`, bounded fact-only `PatternTrace`, and the existing Sidecar as sole terminal-answer adjudicator. Frozen Layer 2/3 evaluation and blind review produced the joint `SHIP` decision. |
| `273` | Mailbox-Driven Agent Wait + Telemetry/Control Separation | `v0.7.74` | [v0.7.74](features/v0.7.74.md#feature_273-mailbox-driven-agent-wait-and-telemetrycontrol-separation) | Model coordination waits only on scoped mailbox/user/interruption/timeout activity; progress remains SDK/UI telemetry. Safe-boundary synthetic delivery, post-transcript completion acknowledgement, explicit pending-delivery recovery, and child-turn queue deduplication provide one-shot completion evidence across restart. |
| `272` | Reliable Full-Coverage Context Compaction + Durable Exact-History Recovery | `v0.7.74` | [v0.7.74](features/v0.7.74.md#feature_272-reliable-full-coverage-context-compaction-and-sdk-observability) | Always-on minimum-threshold policy, effective-trigger tail protection, complete eligible-prefix transaction, exact user-query ledger, context-owned events, bounded transcript pages/chunks/search, and durable-before-evict exact history for root and isolated persistent child Sessions. |
| `271` | First-Run Provider Setup + Runtime Auto LLM Reliability Contract | `v0.7.73` | [v0.7.73](features/v0.7.73.md#feature_271-first-run-provider-setup-and-secure-restart-handoff) | Historical first-run and reliability base remains shipped; FEATURE_297 supersedes its configurable timeout/speculative-window and permission-ordering semantics with fixed 90/180 review and capability v5/settings v2. |
| `270` | Ultra-Aligned Adaptive Multi-Agent Actor Control Plane | `v0.7.72` | [v0.7.72](features/v0.7.72.md#feature_270-ultra-aligned-adaptive-multi-agent-actor-control-plane) | One Runtime-owned Actor/Turn tree and scheduler replaces the parallel child-task authorities; AMA gains bounded adaptive recursion, durable observation, safe follow-up/interruption, unified Workflow/external execution, and the canonical collaboration surface while AMAW retires. |
| `266` | Learning Center + Learned Capability Runtime Control Plane | `v0.7.72` | [v0.7.72](features/v0.7.72.md#feature_266-learning-center--learned-capability-runtime-control-plane) | Runtime-owned Learning Center, Learned Area lifecycle/events/cursors, lower-precedence learned Skills, governed actions, and inline/Worker/daemon SDK plus REPL parity. |
| `269` | Shared Daemon Multi-Client Consistency + Secure Host Bridges | `v0.7.69` | [v0.7.69](features/v0.7.69.md#feature_269-shared-daemon-multi-client-consistency--secure-host-bridges) | Authoritative shared Coder daemon observation/resync, durable operations, transport-safe AskUser/permissions, run-scoped credential and Host Tool bridges, recovery facts, and daemon/inline owner fencing. |
| `268` | Hot-Reloadable Integration Configuration Split | `v0.7.69` | [v0.7.69](features/v0.7.69.md#feature_268-hot-reloadable-integration-configuration-split) | Base split/template/migration/hot-reload scope shipped in v0.7.69; the v0.7.71 closure adds source-owned, fail-closed per-Agent hot `enabled` reconciliation without peer rediscovery. |
| `267` | Bidirectional A2A Client Executor + KodaX Agent Server | `v0.7.69` | [v0.7.69](features/v0.7.69.md#feature_267-bidirectional-a2a-client-executor--kodax-agent-server) | Bounded A2A 1.0 client/server base shipped in v0.7.69; the v0.7.71 closure adds external-issuer OAuth Client Credentials/JWT Resource Server profiles and activation hardening alongside trusted Agent/Skill/tool admission, durable tasks, and explicit artifact publication. |
| `260` | KodaX Memory Agent — Proactive Execution Recall + Scoped Memory Consolidation | `v0.7.68` | [v0.7.68](features/v0.7.68.md#feature_260-kodax-memory-agent--proactive-execution-recall--scoped-memory-consolidation) | Thin experimental agent-layer Memory Agent over F228; exact scoped zero-wait recall, deliberate read-only query, trace-only decision receipts, bounded outcome/review lifecycle, consult-before-write promotion, policy-versioned cache-safe integration, deterministic safety gates, and passing v2 routing eval. |
| `261` | Searchable Session Resume TUI + Session Listing Pagination | `v0.7.67` | [v0.7.67](features/v0.7.67.md#feature_261-searchable-session-resume-tui--session-listing-pagination) | Bare `-r` searchable/paged keyboard picker with full selected ID, deterministic ID-first/exact-title resume and duplicate disambiguation, meaningful ACP titles, Embedded/Daemon `surface` + cursor listing, zero-message suppression, isolated ACP tests, and preview-first reversible ACP pollution cleanup. |
| `259` | Cost-Disciplined Agent Build Loop + Review Handoff Optimization | `v0.7.67` | [v0.7.67](features/v0.7.67.md#feature_259-cost-disciplined-agent-build-loop--review-handoff-optimization) | Layer 1 complete; Layer 2 shows material semantic value with no regression after retiring official Kimi; bounded Layer 3 passes 8/8 proposed vs 6/8 baseline, reduces total tokens 16.9%, standard-review median tokens 57.2%, primary starts 75%, and duplicate packet reads 83.3%. Main-session recommendation: `recommend-ship`. |
| `258` | External Agent Executor Plane + Dispatchable Agent Catalog | `v0.7.67` | [v0.7.67](features/v0.7.67.md#feature_258-external-agent-executor-plane--dispatchable-agent-catalog) | Protocol-neutral host-injected executor plane, redacted/policy-filtered catalog, durable task ledger, Worker and Workflow routing, Embedded/Daemon parity, public in-process Daemon factory bootstrap, Reference Executor, and security/recovery conformance. |
| `257` | Constructed Handler Worker Fault Isolation | `v0.7.66` | [v0.7.72](features/v0.7.72.md#feature_257-constructed-handler-worker-fault-isolation) | Delivered ahead of the original v0.7.72 slot. Constructed JavaScript handlers run in persistent per-handler Workers, use reverse host tool RPC, hard-terminate CPU loops, and cannot resurrect active/queued work after revoke. |
| `256` | Worker-Hosted Embedded Runtime + Hard Disposal | `v0.7.66` | [v0.7.71](features/v0.7.71.md#feature_256-worker-hosted-embedded-runtime--hard-disposal) | Delivered ahead of the original v0.7.71 slot. Adds optional embedded Worker ownership, MessagePort protocol reuse, hard-dispose capability negotiation, DTO-only transport, and release sidecar packaging. |
| `255` | KodaX Runtime Daemon + Local Transport | `v0.7.66` | [v0.7.66](features/v0.7.66.md#feature_255-kodax-runtime-daemon--local-transport) | Local named-pipe/Unix-socket daemon, detached ownership, multi-client sessions/runs/events/permissions/config/catalog/artifact/diagnostic services, schema-validated protocol, and CLI/SDK host parity. |
| `254` | Runtime Host Migration + Control Plane Hardening | `v0.7.66` | [v0.7.65](features/v0.7.65.md#feature_254-runtime-host-migration--control-plane-hardening) | Host/runtime consolidation plus context budgets, small-window tool exposure planning, `tool_search` / `tool_describe` / `tool_call` reachability, target-only permission checks, result budgets, compaction pressure, and deterministic 6/6 exposure evals. |
| `253` | KodaX Runtime Contract + Embedded Runtime API | `v0.7.66` | [v0.7.64](features/v0.7.64.md#feature_253-kodax-runtime-contract--embedded-runtime-api) | Embedded Runtime sessions/runs/events/permissions/workflows facade and public `/runtime` subpath, developed in the v0.7.64 slot and released in the combined v0.7.66 cut. |
| `228` | Unified Memory Control Plane + Memory Governance | `v0.7.62` | [v0.7.62](features/v0.7.62.md#feature_228-unified-memory-control-plane--memory-governance) | Released in `v0.7.62` (2026-07-06). Reuses the F224 learning proposal store for memory handoffs, adds agent-layer typed memory refs/snapshots/previews, fingerprint-guarded approval writes, thin `/memory` REPL commands, deterministic task-aware memory packs, bounded prompt memory-index injection, governance/curator reports with a 200-report cap, feedback-triggered review contracts, and host trace metadata for selected memory refs. No vector DB, embeddings, or second memory database. |
| `252` | Workflow Quality Preflight + Review/Audit Verification Lints | `v0.7.61` | [v0.7.61](features/v0.7.61.md#feature_252-workflow-quality-preflight--reviewaudit-verification-lints) | Released in `v0.7.61` (2026-07-06). Phase A (deterministic contract lint only): `quality-lint.ts` (`lintRestrictedWorkflowSource` / `assertRestrictedWorkflowQuality`) runs in restricted workflow module materialization + the coding host with host `maxAgents`, hard-failing three contract classes before a run starts — unawaited workflow-command variable in a boolean position (no Proxy trap for object truthiness), top-level structured-output field access that belongs under `result.structured`, and literal `[...]`/`.map()` agent fanout above manifest/host caps. Review/verifier/generic quality heuristics intentionally NOT emitted as model-visible warnings (false-positive review narrowed the feature). Layer 2 strengthens review/audit templates to make verifier stages explicit. Layer 3 (gated strong-tier LLM reviewer) deferred behind future policy/eval. Deterministic — no LLM eval. |
| `251` | Tool-Output Token Efficiency（rtk 参考，2026-07-14 纠偏） | `v0.7.61` | [v0.7.61](features/v0.7.61.md#feature_251-tool-output-semantic-compression-rtk-style-token-killer) | Original command-aware body compression released in `v0.7.61` (2026-07-06); corrected after one replay showed an automatic lossy summary followed by one attributable raw recovery read/additional tool-result cycle (a separate format-command rerun had its own escaping failure; no unsupported population/token percentages are claimed). Authoritative tool behavior: collect full output; apply only contract-equivalent normalization when strictly shorter; keep compiled/declarative lossy filters off by default; use zero semantic adapters for compound Bash; decide once for the complete parallel-result batch using the largest final input `Pmax` satisfying `Pmax + provider output reserve + max(2048, ceil(Pmax * 3%)) <= contextWindow`, then admit at most `Pmax - current physical input`; return all results verbatim when they fit, otherwise persist full content once and emit an idempotent `KODAX_RESULT_INCOMPLETE` continuation. Its historical capacity-only large-compaction trigger is superseded by FEATURE_272/v0.7.74; the tool-result and microcompaction rules remain current. 32KB/600 lines are not token policy; 512KiB is only memory→spool. rtk informs request shaping/command awareness, not transparent lossy post-processing. |
| `250` | Progressive Disclosure for the AMA/AMAW Managed Tool Path | `v0.7.60` | [v0.7.60](features/v0.7.60.md#feature_250-progressive-disclosure-for-the-amaamaw-managed-tool-path) | Released in `v0.7.60` (2026-07-04). The original managed-path release hint-swapped 13 non-mcp tools (repo-intel + web/code + goal) with unchanged schemas. **v0.7.74 correction:** `get_goal` / `create_goal` / `update_goal` now stay resident with full lifecycle contracts on SA and AMA; the former hints saved only about 109 estimated tokens in total and made `get_goal` 12 tokens larger. The deferred set is otherwise unchanged and now contains exactly 11 tools (6 repo-intel + 4 web/code + `run_workflow`); `mcp_*` remain resident. No handler, permission, Goal-state, or compaction-protection behavior changed, and `tool_search` plus Goal receipts remain protected in `PRUNE_PROTECTED_TOOLS`. |
| `249` | AMA Natural-Language Workflow Activation | `v0.7.59` | [v0.7.60](features/v0.7.60.md#feature_249-ama-natural-language-workflow-activation) | Released in `v0.7.59` (2026-07-03). Widened `buildWorkflowToolHost` so AMA also hosts `run_workflow` on an explicit natural-language request; AMAW additionally self-activates on complexity via the FEATURE_248 directive (independent `amawOrchestrationAvailable` gate, verified structurally separate). SA unchanged. Design doc filed under v0.7.60; shipped early in the v0.7.59 rollup. |
| `248` | AMAW Mode-Level Orchestration Directive | `v0.7.59` | [v0.7.59](features/v0.7.59.md#feature_248-amaw-mode-level-orchestration-directive) | Released in `v0.7.59` (2026-07-03). AMAW-gated mode-level `ORCHESTRATION DEFAULT` standing directive + PLAN-TIME COMMITMENT flow-fix (prompt-only, narrowed-SHIP: task-inception activation; mid-task re-architecture a documented non-goal). Leak-closed via optional `ManagedRolePromptContext.amawOrchestrationAvailable`. See v0.7.59.md §6/§6.1. |
| `247` | SDK Agent-Profile Surface (KodaX-Space Partner) | `v0.7.58` | [v0.7.58](features/v0.7.58.md#feature_247-sdk-agent-profile-surface-kodax-space-partner) | Released in `v0.7.58` (2026-07-02). Profile-gated `KodaXAgentProfile` (R1–R9): identity/instruction injection, tool-visibility policy, Sidecar Verifier binding + verdict attribution, `onEffectiveConfig` snapshot, structured profile/runtime metadata across `fork()`, imperative `compactSession()`, session/profile/toolCall attribution, and a `reads-network` side-effect class. Default Coding Agent byte-identical when no profile is set. Built on the concurrent `feature/partner-sdk-support` branch. |
| `246` | Claude-Code-Parity Workflow (inline authoring + structured output + streaming pipeline + same-session resume; absorbs `232`, parity subset of `231`) | `v0.7.58` | [v0.7.58](features/v0.7.58.md#feature_246-claude-code-parity-workflow--inline-authoring--structured-output--streaming-pipeline--same-session-resume) | Released in `v0.7.58` (2026-07-02). Model-callable `run_workflow` inline authoring (scout-then-author; `sideQuery` generator demoted to headless/SA fallback), structured child output via `outputSchema`, no-barrier `wf.pipeline`, same-session resume via `resumeFromRunId` (content-addressed result cache; `Date.now`/`Math.random` now throw in-sandbox), nested `wf.workflow`, per-agent phase + per-child effort, `/workflow` command intelligence, and mode-distinct SA/AMA/AMAW activation. ADR-044/046/047/048. Neutral run-lifecycle manager lifted to `@kodax-ai/agent`. |
| `245` | Workflow Generation Robustness + Runtime Partial-Result Salvage | `v0.7.58` | [v0.7.58](features/v0.7.58.md#feature_245-workflow-generation-robustness--runtime-partial-result-salvage) | Released in `v0.7.58` (2026-07-02). Generation-time: static literal-taskId rejection, smoke asserts taskId/evidenceRefs identity, adversarial smoke, taskId randomization, and repair hardening. Runtime: mid-run failures surface completed-child outputs instead of a bare failure. Cross-process replay was once deferred to F231 and was removed from active v0.7.x by the 2026-07-12 review. |
| `221` | White-Labelable Self-Knowledge Manual | `v0.7.58` | [v0.7.58](features/v0.7.58.md#feature_221-white-labelable-self-knowledge-manual) | Released in `v0.7.58` (2026-07-02). `selfManual.baseTopics` (seed all/none/subset) + `KODAX_UNDERLYING_CAPABILITY_TOPICS` + `MANUAL_REGISTRY` export; `kodax_manual` tool description + self-knowledge routing rule re-branded from `selfManual.productName` (config-path clauses gated to the default product). Extends FEATURE_218; default output byte-identical. |
| `243` | Built-in Repository Intelligence + Codebase Mastery Parity | `v0.7.57` | [v0.7.57](features/v0.7.57.md#feature_243-built-in-repository-intelligence--codebase-mastery-parity) | Released v0.7.57 (2026-06-28). Replaces external Repointel runtime with built-in full/light repo-intelligence, semantic worker sidecar, `relationship_scan`, repo-explorer agent, and `/repo-intel` controls. |
| `242` | Lean Review + Project Instructions Bootstrap | `v0.7.57` | [v0.7.57](features/v0.7.57.md#feature_242-lean-review--project-instructions-bootstrap) | Released v0.7.57 (2026-06-28). Adds lean review command path and project instruction bootstrap updates for the current Worker + Sidecar architecture. |
| `241` | SDK Timeout Control Surface | `v0.7.57` | [v0.7.57](features/v0.7.57.md#feature_241-sdk-timeout-control-surface) | Released v0.7.57 (2026-06-28). Adds seconds-based SDK timeout config; LLM request timeout normalization lives in `@kodax-ai/llm`, with coding adapting it to provider resilience. |
| `233` | Effort-First Reasoning Control System | `v0.7.57` | [v0.7.57](features/v0.7.57.md#feature_233-effort-first-reasoning-control-system) | Released v0.7.57 (2026-06-28). Makes `effort` the primary reasoning control, keeps legacy `reasoningMode`/`--reasoning` as compatibility input, adds `zai-coding`, and documents LLM-layer passive effort learning semantics with the agent-layer default capability cache. |
| `240` | Cross-Protocol `stopReason` Normalization + Terminal Semantics Dispatch | `v0.7.56` | [v0.7.56](features/v0.7.56.md#feature_240-cross-protocol-stopreason-normalization--terminal-semantics-dispatch) | Implemented 2026-06-24. Adds provider-neutral stop-reason classifier in `@kodax-ai/llm`, wires max-token and managed-protocol gates through it, and gives `pause_turn`, refusal/content-filter, and unknown values explicit terminal handling. |
| `239` | SDK Multimodal Input + Clipboard Image Public API | `v0.7.56` | [v0.7.56](features/v0.7.56.md#feature_239-sdk-multimodal-input--clipboard-image-public-api) | Implemented 2026-06-24; expanded 2026-06-25 for Space and relayered in v0.7.57. Adds `@kodax-ai/kodax/media`, canonical `@kodax-ai/agent/media`, `@kodax-ai/coding/media` compatibility re-exports, shared image clipboard/normalization/persistence helpers, stable image/file/video input artifact contracts, model-level input capabilities, runtime artifact validation, GIF boundary docs, and queued follow-up artifacts. |
| `224` | Self-Improvement Skill Loop (procedural learning triage + SkillCurator v1) | `v0.7.54` | [v0.7.54](features/v0.7.54.md#feature_224-self-improvement-skill-loop) | Released v0.7.54 (2026-06-23). Turn-level learning triage → durable proposal store + usage/trust ledgers → governed, snapshot-safe skill apply via `/learn` (`pending`/`diff`/`approve [--ack-impact]`/`reject`). Approve-apply orchestration exposed from `@kodax-ai/agent` as `approveStoredLearningProposal`. Shipped alongside session recovery, extension discovery + runtime composition, ACP capability multiplexing, and a GLM model refresh. |
| `174` | `kodax sessions dedupe` | `v0.7.53` | [v0.7.53](features/v0.7.53.md#feature_174-kodax-sessions-dedupe) | Released v0.7.53 (npm + tag + GitHub Release, 2026-06-19). Dry-run-first ghost-session cleanup; only uniquely-matched `runner-*` ghosts move to a reversible `.dedupe-archive`. |
| `211` | Interactive-Mode Extension/MCP Session State Cross-Resume Persistence | `v0.7.53` | [v0.7.53](features/v0.7.53.md#feature_211-interactive-mode-extensionmcp-session-state-cross-resume-persistence) | Released v0.7.53 (2026-06-19). Runtime extension state snapshotted back to the REPL host and restored across `-r` / `-c`; preserves the FEATURE_173 single-writer invariant. |
| `237` | Todo-drift nudge (warn-only unclaimed-work reminder) | `v0.7.53` | [v0.7.53](features/v0.7.53.md#feature_237-todo-drift-nudge-warn-only-unclaimed-work-reminder) | Released v0.7.53 (2026-06-19). Warn-only observer arms a one-shot `<system-reminder>` + `onTodoDriftWarning` telemetry when work starts with pending-but-unclaimed todos; paired prompt eval. |
| `236` | Workflow Inline Skill Reference Propagation | `v0.7.51` | [v0.7.51](features/v0.7.51.md#feature_236-workflow-inline-skill-reference-propagation) | Released v0.7.51 (2026-06-17). Workflow generator expands inline `/skill:<name>` and known bare slash skill references before harness generation; child briefings fail closed to the `skill` tool for unexpanded references. |
| `234` | Workflow Run Host Attribution (`hostMetadata`) | `v0.7.51` | [v0.7.51](features/v0.7.51.md#feature_234-workflow-run-host-attribution-hostmetadata) | Released v0.7.51 (2026-06-17). Additive `hostMetadata?: Record<string,string>` on workflow snapshot/options; eval non-trigger. |
| `230` | Durable TUI Tool Transcript Replay | `v0.7.51` | [v0.7.51](features/v0.7.51.md#feature_230-durable-tui-tool-transcript-replay) | Released v0.7.51 (2026-06-17). Terminal `tool_group` replay cache + message-derived fallback + SDK transcript contract. |
| `229` | Workflow Process Events + SDK/System Progress Surface | `v0.7.50` | [v0.7.50](features/v0.7.50.md#feature_229-workflow-process-events--sdksystem-progress-surface) | Released v0.7.50 (npm + tag + GitHub Release, 2026-06-17). |

---

## 相关文档入口

- [Product Requirements](PRD.md)
- [Architecture Decision Records](ADR.md)
- [High-Level Design](HLD.md)
- [Detailed Design](DD.md)
- [Archived Features](FEATURES_ARCHIVED.md)
- [Known Issues](KNOWN_ISSUES.md)

---

## 2026-08-08 v0.7.89+ Roadmap Slide to 0.8.x / 0.9.x

At explicit user direction, every planned `v0.7.x` feature at `v0.7.89` and later
moves out of `0.7.x` into `0.8.x`, and the original `0.8.x` features slide to `0.9.x`.
`v0.7.90`-`v0.7.105` return to debug/patch slots; Issue 256 (v0.7.85 bug fix) and
FEATURE_289 (v0.7.85) are below the cutoff and are unchanged. FEATURE_262 (v0.9.0)
is also unchanged.

- `FEATURE_278`, `FEATURE_279`, `FEATURE_282`, `FEATURE_283`, `FEATURE_285`:
  `v0.7.90` -> `v0.8.0`.
- `FEATURE_280`: `v0.7.91` -> `v0.8.1`.
- `FEATURE_287`: `v0.7.93` -> `v0.8.3`.
- `FEATURE_288`: `v0.7.94` -> `v0.8.4`.
- `FEATURE_265`: `v0.7.95` -> `v0.8.5`.
- `FEATURE_105`: `v0.7.100` -> `v0.8.10`.
- `FEATURE_225` (InProgress): `v0.7.105` -> `v0.8.15`.
- `FEATURE_007`, `FEATURE_030`, `FEATURE_093`: `v0.8.5` -> `v0.9.5`.
- `FEATURE_113`: `v0.8.7` -> `v0.9.7`.
- `FEATURE_139`: `v0.8.25` -> `v0.9.25`.

Design documents relocated to their new version homes
(`docs/features/v0.8.x.md`, `v0.9.x.md`) with updated Status/Target fields; the prior
version files retain their headers and historical content with a relocation pointer.
The `v0.8.5.md` vision document (F007/030/093) slid wholesale to `v0.9.5.md`; the
`v0.8.5.md` filename became the FEATURE_265 home in that 2026-08-08 slide (and
the later 2026-08-20 +10 slide moved that home to `v0.8.15.md`). Displaced tombstones (`v0.9.5`
archived staging, `v0.8.15` cancelled FEATURE_125 design) were preserved verbatim in
`FEATURES_ARCHIVED.md`.

## 2026-08-16: FEATURE_294 — Host Tools first-class visibility

- Status: Implemented (released in `v0.7.89`)
- Design: [v0.7.89.md](features/v0.7.89.md)
- Summary: run-bound host tools materialize into the agent tool table as
  run-scoped definitions (never in `TOOL_REGISTRY`), the cached capability
  catalog gains a `## Host Capability Provider (run-bound)` line with a
  content-hash revision, lease revoke removes the surface fail-closed,
  bindings with colliding names are rejected up front, and A2A can
  authorize `host:` capability ids. Capability `runBoundHostTools` bumps
  to `2` (`materializedAgentTools`).

## 2026-08-20 v0.8.x +10 Slot Slide

At explicit user direction, every `0.8.x` version slot from `v0.8.0` onward
slides 10 minor slots later. `0.9.x` targets are unchanged.

- `FEATURE_278` / `FEATURE_279` / `FEATURE_282` / `FEATURE_283` / `FEATURE_285`:
  `v0.8.0` -> `v0.8.10`.
- `FEATURE_280`: `v0.8.1` -> `v0.8.11`.
- `FEATURE_287`: `v0.8.3` -> `v0.8.13`.
- `FEATURE_288`: `v0.8.4` -> `v0.8.14`.
- `FEATURE_265`: `v0.8.5` -> `v0.8.15`.
- `FEATURE_105`: `v0.8.10` -> `v0.8.20`.
- `FEATURE_225` (InProgress): `v0.8.15` -> `v0.8.25`.

Design documents were renamed with updated headers and Target fields. The two
relocation tombstones slid with their slots (`v0.8.7` -> `v0.8.17`,
`v0.8.25` -> `v0.8.35`) and remain free slots. Vacated `0.8.x` numbers
(`v0.8.0`-`v0.8.9`, `v0.8.12`, `v0.8.16`-`v0.8.19`, `v0.8.21`-`v0.8.24`,
`v0.8.26`-`v0.8.34`) return to free debug/patch capacity. A pre-existing
control-character defect in the old `v0.8.5.md` Version header was repaired
during the rename.

## 2026-10-12 FEATURE_301 Completion

Initial managed optional Artifact SDK and PPT repair/review loop implemented, tested and reviewed on 2026-10-12, then tagged as alpha.4. Four visual evidence contracts were established; the additional backends below are subsequent work.

## 2026-10-13 Unified Artifact SDK Additions

Commit `27d08788` extends the same execution/evidence seam with public preparation and checked image reading, PDF/PNG/JPEG/WebP/SVG/DOCX rendering, local HTML loaded viewports and SMIL samples. Full regression: 16,589 passed. SDK ready/coverage never certifies visual quality; native DOCX fidelity remains unverified. Automatic GLM/DeepSeek image review was observed, but full repair/re-review/delivery has not passed all smoke checks and model-facing schema gaps remain. See [SDK](ARTIFACT_SDK.md), [accepted design](ADR.md#unified-artifact-execution-and-evidence-boundary), [regression guide](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md) and [E2E evidence](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md#natural-task-observations-2026-10-13). This work ships in `v0.7.97-alpha.5`.
