# Embedded Host Context Streamlining, Unified Run-Start Ephemeral Projection & Budget Wrap-Up Hardening (`FEATURE_347`)

- **Date**: 2027-01-01
- **Target Version**: `v0.8.0` (zero Host protocol revision bump; amends `ADR-112`)
- **Baseline Audited**: `0.8.0-alpha.6` (`aac5fbbdd`, confirmed 100% orthogonal to `FEATURE_346` `dd58a9384`)
- **Status**: In-flight design record (retire into `docs/ADR.md`, `docs/HLD.md`/`docs/DD.md`, and `docs/test-guides/v0.8.0_TEST_GUIDE.md` upon shipping)
- **Feature Design Block**: [FEATURE_347](../features/v0.8.0.md#feature_347-embedded-host-context-streamlining-unified-run-start-ephemeral-projection--budget-wrap-up-hardening)

---

## 1. Trigger & Empirical Evidence

KBot (an embedded desktop / general-purpose Agent on `KodaX 0.8.0-alpha.6`, `aac5fbbdd`) audited 3 benchmark experiments totaling **1,339 main model requests** across GIMP, LibreOffice, browser, email, file editing, and desktop automation tasks with `prompt: { kodaxGuidance: 'omit' }`:

1. **Issue 1 (`prompt.ephemeral` & `prompt.context` framing overhead + OpenAI wire chronology)**:
   - Passing an 82-char compact JSON via `prompt.ephemeral` added **+550 chars** net message content (`82` payload + `429` `application-context.ephemeral-reference` + `35` heading + `4` newlines), repeated **per entry** (`packages/coding/src/prompts/prompt-spec.ts:251-259`, `static-text.json:115`) — up to ~7,486 chars of boilerplate at max 16 entries, whereas image-bearing `buildRunEphemeralObservationBlocks` (`prompt-spec.ts:268-293`) already emits its trust notice **once per Run**.
   - `prompt.context` (`kind: 'reference'`) repeats `application-context.reference` (**324 chars**, `static-text.json:114`) on every entry.
   - Standalone text-only `prompt.ephemeral` rides `ephemeralSuffix`. On OpenAI Chat (`packages/llm/src/providers/openai.ts:118-132`), iter 1 mutates opening user message `k` directly, while iter 2..N jumps to a brand-new trailing `{ role: 'user' }` **after** `{ role: 'tool' }` — causing both **iter-1 → iter-2 prefix-cache invalidation** and **inverted chronology** (stale Run-start window state shown after the latest tool result).
2. **Issue 2 (`kodaxGuidance: 'omit'` coding/review guidance leakage)**:
   - 100% of 1,339 requests carried `REVIEW SCOPE:` (`worker-role-prompt.ts:227-273, 395`) and `SKILL_CATALOG_INSTRUCTIONS` (`1,213` chars fixed prose at `skill-registry.ts:48-65`, even with 1 `a2ui` skill).
   - Four concrete bugs confirmed in source:
     - `'skill'` is inside `REPO_INTELLIGENCE_SECTION_TOOL_NAMES` (`tool-capabilities.ts:72`), injecting a 312-char `REVIEW SCOPE:` (`change-set review`, `dirty worktree`) even on a `skill`-only session.
     - Commit `95182e453` introduced a duplicate `"settle live ..."` termination sentence in `worker.omit.actor-termination` alongside `worker.full.collaboration` and `worker.limited-collaboration.integrate` (+115 chars).
     - `buildWorkerReviewFanoutContract` (`worker-role-prompt.ts:65-106`) is not gated on local workspace/repo/diff tools, allowing non-coding desktop prompts mentioning `"review"`/`"审查"` + systemic/security keywords to inject 395–596 chars of `"repository-wide review"` / `"dirty-worktree"`.
     - `hasScratchTools` (`role-prompt.ts:139`) bundles `bash` and `write`, leaking `"write creates parents; do not mkdir first"` to `bash`-only sessions while keeping `"Helper scripts / scratch files are a last resort."` under `omit`.
3. **Issue 3 (Stall detection, `report_stall_judgment`)**: 8 / 1,347 requests (0.59%), already uses domain-neutral `stall-sidecar.dynamic.system` for custom `host_tool` surfaces (`prompts.ts:110-118`), async 5s fail-open. Kept low priority (YAGNI). Note for future Computer Use: `stall-sidecar/index.ts:106-110` flattens image tool results to `'[image]'`.
4. **Issue 4 (Budget exhaustion & `wrapUpOnLastIter`)**: KBot's runner passed `wrapUpOnLastIter: false`; however, audit uncovered a real SDK bug where `budget.maxProviderAttempts` passes `singleAttempt: true` (`llm-adapter.ts:1402, 1645`), disabling the automatic `tool_choice: 'none'` 400 fallback in `anthropic.ts` / `openai.ts` / `openai-responses.ts`, plus SDK type/doc drift (`ClientSessionPolicy.prompt` allows `ephemeral`, `host-platform.md` omits `prompt.ephemeral`).

---

## 2. Resolved Design Decisions (`P1 + 2A + 3A`)

| Decision | Choice | Rationale & Trade-Off Accepted |
|---|---|---|
| **1. Text-only `prompt.ephemeral` wire placement** | **P1 — Unify all `prompt.ephemeral` onto `projectRunStartEphemeralBlocks`** (opening user message `k`) | Zero new config/protocol revision. Fixes chronology inversion across all providers and OpenAI Chat iter-1 → iter-2 cache jump. Reuses rev-12 iter-1 `messageCacheBreakpoint` guard, `containsEphemeralContext: true`, and warm-cache exclusion. ACP CLI-bridge (`acp-base.ts:211-241`) keeps `ephemeralSuffix` fallback because it sends only the latest message. **Accepted trade-off**: amends rev-10 compaction survival (text-only snapshot drops if mid-Run compaction drops opening turn `k`, matching rev-12 images) and accepts Run 2 iter-1 cache rebuild on Run 1 post-`k` outputs when Run 2 arrives within cache TTL (same as rev-12). |
| **2. Generic `REVIEW SCOPE:` under `kodaxGuidance: 'omit'`** | **2A — Amend `ADR-112`: move generic `REVIEW SCOPE:` (without repo/diff/LSP tools) to `tag: 'guidance'`** | Generic `bash`/`read`/`grep`/`glob` tools must not imply code-review workflow when the embedder explicitly opts into `kodaxGuidance: 'omit'`. Default `keep` read-only reviewers and explicit repo-tool sessions remain unchanged; `omit` + `['read', 'grep']` PR-review embedders provide their own review-scope rule. Requires updating `ADR-112`, `kodax-host.capability-gating.test.ts:242-265`, and `role-prompt.test.ts:1040-1080`. |
| **3. `SKILL_CATALOG_INSTRUCTIONS` (1,213 chars)** | **`S-Lite` (relocate P6 + single-source ~477c rewrite, gated by L2 eval)** | KBot confirmed `a2ui` requires autonomous discovery (cannot use `disable-model-invocation: true`). Dedicated 3-angle + 2-angle `/council` unanimously picked `S-Lite` over `S-Compact` (2:0): `S-Lite` captures 76%–81% of total savings (−736c, −61% catalog) while preserving `@kodax-ai/agent` standalone single-source ownership, leaving `tool.skill.*` untouched, and avoiding Issue 415 dual-text projection drift (`skills-addendum` never passes through `workerStableCapabilityContent`). Empty model-visible skill catalogs also hide the `skill` tool in `E01`. |

---

## 3. Detailed Architecture & Security Design

### 3.1 Prompt Surface Hygiene (`packages/coding`)
1. **`tool-capabilities.ts`**: Remove `'skill'` from `REPO_INTELLIGENCE_SECTION_TOOL_NAMES`.
2. **`worker-role-prompt.ts`**:
   - Split `renderRepoIntelligenceTools` so explicit repo/diff/LSP tool guidance stays `capability`, while generic `REVIEW SCOPE:` (`local-review` / `spawn_agent` review line, `audit-scope`, `Prefer grep/glob`) is tagged `guidance` (omitted when `omitGuidance === true` and no repo/diff/LSP tools are active).
   - Remove duplicate `worker.omit.actor-termination` emission whenever `AGENT_CONTROL_TOOLS.some(hasTool)` (since both full and limited collaboration sections already state `"settle live ... or report intentionally active canonical paths and unresolved ownership"`).
   - Gate `buildWorkerReviewFanoutContract` (`REVIEW BREADTH:`) on presence of local workspace/repo/diff tools.
3. **`role-prompt.ts` & `static-text.json`**:
   - Split `Workspace discipline` into:
     - `guidance`: `"Helper scripts / scratch files are a last resort."` (omitted under `omit`).
     - `write`-gated runtime fact: `"write creates parents; do not mkdir first"` (also add concisely to `tool.write.description` or gate strictly on `has('write')`, never on `bash`-only).
     - `bash`-gated OS/shell runtime safety: `"(for empty dirs use host mkdir)"` and `"If command lookup fails, use the host shell equivalent."` (plus cross-platform command table when host OS is unknown).

### 3.2 Structural Fencing, Header Deduplication & Run-Start Projection (`packages/coding`, `packages/llm`)
1. **Never weaken anti-spoofing prose**: Per `docs/ADR.md:138-144`, keep the full anti-spoofing wording in `application-context.reference` (324 chars) and `application-context.ephemeral-reference` / `ephemeral-observation`.
2. **Deterministic tag fencing (cache-safe, zero DOM false-rejections)**:
   - Wrap projected ephemeral blocks in `<ephemeral-turn-context trust="untrusted">...</ephemeral-turn-context>` (preceded by blank-line break so OpenAI Chat's `.join('\n')` in `openai.ts:1632-1668` never fuses user prompt with untrusted data).
   - Emit the trust notice **once** at the top of the group, wrapping each entry in `<ephemeral-reference key="${key}">...</ephemeral-reference>` or `<ephemeral-observation key="${key}">...</ephemeral-observation>`.
   - Escape opening/closing wrapper tags inside untrusted entry text (`</?ephemeral-(?:turn-context|observation|reference)\b` → `&lt;...`) — deterministic (no random nonce), zero overhead on normal text, blocks cross-entry heading/tag breakout.
   - Strip/reject `\r`, `\n`, and `]` in `image.name` (`prompt-spec.ts:103-110`).
3. **Envelope-level `prompt.context` reference header hoisting**:
   - In `createManagedRunContextMessage` (`managed-run-context.ts:27-44`), accept optional `kind?: 'rule' | 'reference'` on sections. Whenever the envelope's emitted `applicationSections` (whether Run 1 full or Run 2 single-key retained delta) contains ≥ 1 `kind === 'reference'` section, emit `staticText('application-context.reference')` **once** at the top of the reference block and wrap each entry in fenced `<application-reference key="${key}">...</application-reference>` (escaping `</?application-reference\b` so untrusted reference text cannot spoof `## Application rule:`).
4. **Unified Run-start projection & budget telemetry**:
   - Route standalone text-only `prompt.ephemeral` through `projectRunStartEphemeralBlocks` alongside image-bearing entries, keeping `ephemeralSuffix` strictly for live runtime cues (`WRAP_UP_ON_LAST_ITER_SUFFIX`, reflections, reminders) and ACP CLI-bridge fallback (`acp-base.ts`).
   - Account for `runEphemeralBlocks` text/media footprint in `payloadBytes`, `emitContextBudgetSnapshot`, and `beginPromptCacheDiagnostic` (`llm-adapter.ts:1031-1116, 1328, 1389, 1611, 1832`) without double-counting `ephemeralSuffix`.

### 3.3 Budget Wrap-Up & SDK Contract Alignment (`packages/llm`, `packages/coding`, `public_docs/sdk/`, `docs/`)
1. **Decouple `tool_choice: 'none'` 400 fallback from `singleAttempt`**: In `anthropic.ts:1215, 1749`, `openai.ts:1075, 1376`, and `openai-responses.ts:227-232`, allow the protocol-compatibility 400 fallback when `toolChoice === 'none'` even if `singleAttempt: true` was set by `budget.maxProviderAttempts`.
2. **Type & doc alignment**:
   - Narrow `ClientSessionPolicy.prompt` (`packages/coding/src/client-contract.ts:1079`) to exclude `ephemeral` (matching Host runtime `PromptSpec`).
   - Update `public_docs/sdk/host-platform.md` (+ `.zh-CN.md`), `public_docs/sdk/host-protocol-spec.md`, `public_docs/sdk/host-protocol-reference.md`, and `docs/CLIENT_CONTRACT.md` for rev 12/13, unified Run-start `prompt.ephemeral`, and `wrapUpOnLastIter` semantics (`N - 1` action turns + 1 synthesis turn, `code: 'iteration_limit_wrapped_up'`, `limitReached` omitted).

### 3.4 Single-Source Skill Catalog Streamlining (`S-Lite`, `E05`) & Empty-Catalog `skill` Tool Hiding (`E01`)
1. **Empty-catalog `skill` tool hiding (`E01`)**: In `packages/coding/src/agent-runtime/tool-resolution.ts` (aligning standard Host/Coding with `runtime-agent-binding.ts`), omit the `skill` tool definition when the model-visible skill catalog is empty (`skillsPrompt === ''`), avoiding ~346 chars of dead tool schema.
2. **Relocate P6 (`Active skill invocation`, 226c) into `formatFullSkillSection` (`E05`)**: Place the anti-reinvoke sentence inside `packages/coding/src/skill-invocation-format.ts:4-13` (covers both `role-prompt.ts:247` and `reasoning-plan-entry.ts:112`, without touching `buildSkillBlock` which is shared with `toolSkill`), eliminating 226 dead chars from all non-skill turns while keeping the guard adjacent to host-expanded skills (including unstripped Host `/name` inputs).
3. **Single-source `S-Lite` rewrite (`1,213 → ~477` chars, `E05`)**: Rewrite `SKILL_CATALOG_INSTRUCTIONS` in `packages/agent/src/capabilities/skills/skill-registry.ts:48-65` preserving all 4 load-bearing invariants + causal framing + `read SKILL.md` ban; leave `tool.skill.description` and `tool.skill.input_schema` untouched. Validate via 2-arm blind L2 eval (`tests/skill-trigger.eval.ts` extended with `N=1` desktop `a2ui` no-match, matching recall under competing first-step rules, CJK unspaced `/a2ui` + `args`, and Host-expanded unstripped `/a2ui` no-double-call) across Stage 0 (`local/qwen4-35b`) + Stage 1/2 per `benchmark/EVAL_GUIDELINES.md` before updating the SHA-256 lock in `skill-registry.test.ts:59`.

---

## 4. Approved Vertical Slice Breakdown (`E01`–`E05`)

1. **`E01` (Frontier)** — `kodaxGuidance: 'omit'` Prompt Hygiene, Empty-Catalog `skill` Tool Hiding & `ADR-112` Amendment.
2. **`E02` (Frontier)** — Deterministic Structural Fencing & Shared Trust Headers (`ephemeral` group + `Managed Run Context` envelope).
3. **`E03` (Blocked by `E02`)** — Unified Run-Start `prompt.ephemeral` Projection, Budget Telemetry & ACP Fallback.
4. **`E04` (Blocked by `E01, E03`)** — `wrapUpOnLastIter` + `maxProviderAttempts` 400 Fallback Fix & SDK Surface/Docs Alignment.
5. **`E05` (Blocked by `E01`)** — Relocate P6 to `formatFullSkillSection` & `SKILL_CATALOG_INSTRUCTIONS` `S-Lite` (~477c) L2 Blind Eval + SHA-256 Lock.
