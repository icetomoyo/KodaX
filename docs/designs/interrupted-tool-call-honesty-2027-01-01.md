# Interrupted Tool-Call Honesty & Crash-Safe Recovery — In-Flight Design Record

> **Feature**: `FEATURE_346` (`v0.8.0`, unreleased `KodaX-next-dev`, zero Host protocol revision bump)  
> **ADR**: [ADR-115](../ADR.md#adr-115-tell-only-what-you-know--interrupted-tool-call-honesty-retaining-orphans-and-decoupled-turn-cancellation)  
> **Spec & Tickets**: [docs/features/v0.8.0.md](../features/v0.8.0.md#feature_346-interrupted-tool-call-honesty--crash-safe-recovery-arxiv261246686)  
> **Created**: 2027-01-01 (work in flight — retire to Git history upon ship per `AGENTS.md`)  
> **Reference**: Shuyang Xie et al., *Tell Only What You Know: An Empirical Study of How Coding-Agent Harnesses Report Interrupted Tool Calls* ([arXiv:2612.46686](https://arxiv.org/pdf/2612.46686), Dec 2026).

---

## 1. Audit Summary (`/council` Two-Round Verified Findings)

KodaX already implements much of the paper's infrastructure — primary Runs (`runManagedTask → Runner.run`) persist `assistant(tool_use)` before dispatch (`packages/agent/src/primitives/runner.ts:1460-1461` → `packages/coding/src/task-engine/runner-driven.ts:2609-2613`), `packages/host/src/execution-facts.ts:195` writes a synchronous `fs.appendFileSync` WAL before execution, `packages/llm/src/constants.ts:40-41` defines `KODAX_INTERRUPTED_TOOL_RESULT_MARKER`, `packages/coding/src/tools/bash.ts:1671-1675` verifies process-tree cleanup with `[Unknown]`, and `reverse-bridge.ts` propagates `outcomeUnknown: true`.

However, two rounds of cross-examined codebase auditing uncovered **7 concrete mechanisms** where layer contradictions, timing races, and upstream overwrites nullify those safeguards before the resumed LLM sees them:

| Severity | Mode | Root Defect (Verified `file:line`) |
|---|---|---|
| **P0** | `W` + `S` | Upstream `history-cleanup.ts:191-194, 324-348` (`validateAndFixToolHistory` / `cleanupIncompleteToolCalls`), invoked on every turn (`llm-adapter.ts:1167-1168`, `compaction-orchestration.ts:578`, `catch-terminals.ts:100-101`, `storage.ts:2866`), silently **strips** orphan `tool_use` blocks — shadowing `packages/llm`'s `KODAX_INTERRUPTED_TOOL_RESULT_MARKER`. Plus `cleanupIncompleteToolCalls` (`lines 307-322`) scans across prior turns (missing reused IDs); `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` omits `"may still be running"` & `"wait or stop"`; `responses-messages.ts:34` & `cloud-history.ts:14` append over-asserting `"Tool execution was interrupted; no result is available."`; `client-canonical-tools.ts:33-34, 85` labels unanswered/unknown calls `'cancelled'`. |
| **P0** | `S` + `W` | `tool-dispatch.ts:1049-1064` races all cooperative tools against a fixed **750ms** abort timer resolving bare `"[Cancelled] Operation cancelled by user"`. Because `bash.ts:60` `FOREGROUND_CLOSE_DRAIN_MS` is 1,000ms (POSIX) / 2,000ms (Win) and cleanup retries take 1s+2s+4s, slow-draining `bash` commands lose captured partial output (`W`) and `[Unknown] Descendants may still be running` warnings (`S`). |
| **P0** | `W` + `S` | `EDIT_INT`: after `edit`/`write`/`multi_edit` commit to disk, `lsp/service.ts:105` calls `lsp/client.ts:471-493` `waitForDiagnostics` (up to 5,000ms) **without `AbortSignal`**, losing the 750ms race and overwriting `"File edited: ..."` with `"[Cancelled] Operation cancelled by user"`. Active `tool:after` hooks (`extensions/runtime.ts:306-318, 2700`) likewise return bare `CANCELLED_TOOL_RESULT_MESSAGE` on abort. |
| **P0** | `S` + `W` | Remote MCP (`mcp/runtime.ts:1459-1470`) fires advisory `notifications/cancelled` but reports bare `"MCP request cancelled / timed out"` without `outcomeUnknown: true` or remote-continuation warning, and `mcp/transport.ts:484, 695` does not bind per-request `AbortSignal` to HTTP POST/SSE reads. `actors/controller.ts:668-678` settles `interrupt()` as `'interrupted'` before aborting and drops post-abort partial outputs/artifacts at `controller.ts:1174-1180`; `actor-runtime.ts:1039` discards `task.output`/`task.artifacts` on non-completed external A2A tasks. |
| **P1** | `W` | Parallel siblings (`PAR_INT` / `PAR_KILL`): `runner.ts:1560, 1655-1698` calls `throwIfAborted()` after `executeRunnerToolCall` and uses bare `Promise.all`, discarding completed sibling A when sibling B aborts/throws; `runner.ts:1679` rolls back the entire executed tool turn to `recoverableTranscriptBeforeToolTurn` when `toolResultBatchTransform` throws. |
| **P1** | `S` + `W` | `event-wrapper.ts:283` stamps `state: 'completed'` unconditionally in `finally` even on abort; `uiHistory` checkpoints are debounced 500ms (`session-view.ts:32`) + unsynced (`session-views.ts:218-225`) while `runtime-interrupted-run-recovery.ts:46-75` ignores the durable `execution-facts.ts` WAL; `background-shells.ts:249` falsely claims `"No background commands are running."` without scoping to Session-tracked background tasks; zero POSIX `SIGHUP` handling across CLI/REPL/Host. |
| **P2** | `W` + `◦` | Compaction prompts (`coding-compaction-prompts.md`) lack unknown-outcome retention rules; `result-extractors.ts:79` filters `[Tool Error]` before `extractBashResult`; `microcompaction.ts:132` clears aged `outcomeUnknown` results; `compaction.ts:1113` `getAtomicBlocks` assumes strictly adjacent `messages[i+1]`. Also `bash.ts:1581` (`Command: ...\n[Cancelled]...`) and `mcp-call.ts:128` (`[Tool Error]...`) fail `isCancelledToolResultContent` (`.startsWith('[Cancelled]')`), causing `run-substrate.ts:2761` to leak `iter + 1` and burn `managedWorkBudget`. |

---

## 2. `/arena` Decision Summary (Base + Surgical Grafts + Rejections)

Three isolated candidates were blind-judged against a 100-point rubric (X Minimal Surgical `84/100`, Y Typed Epistemic Contract `74/100`, Z Failure-First Determinism `85/100`):

- **Selected Base: Z (Failure-First Determinism)** — strongest runtime/concurrency/hang invariants (`KODAX_DAEMON_SERVE !== '1'` `SIGHUP` guard, `Promise.race` `.catch(() => undefined)` + post-`addEventListener` micro-race fix, `raceCallerAbort` on shared LSP cold spawns, Streamable HTTP SSE `reader.cancel()`, bounded `buildTransformFallbackResults` no-rollback, linear `branch_summary` Script visual witness, `client-canonical-tools` `outcomeUnknown`-before-`cancelled` precedence, cursor-paginated WAL recovery with `inputTargetByCallId`, `HC-01`–`HC-13` model-free matrix), with zero wire/SDK enum breakage.
- **7 Surgical Grafts Absorbed**:
  1. *(From X)* Replace Z's non-existent `captureStructuredToolResult` with `toolMcpCallStructured` (`tool-definitions.ts:729`), fix `isToolMutation(name, runScopedMap)` (`registry-state.ts:443`), and use `AbortError` + `code: 'mcp_cancelled_before_send' | 'mcp_cancelled_in_flight'` (matching `'host_tool_unknown'`) instead of exporting a new `McpCancelledError` class.
  2. *(From X, fixed)* Add `recordInterruptedObservation` inside `actors/controller.ts:1174-1180` to persist post-abort partial `output`/`artifacts`/`artifactDetails` on write-once `'interrupted'` turns (always initializing `stopConfirmed: false` on `interrupt()`, flipping `true` only once the executor actually settles).
  3. *(From X)* Check `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` and `/\[Unknown\]/` inside `extractBashResult` **before** `rejectPlaceholder` (`result-extractors.ts:79, 147`).
  4. *(From Y)* Fix `event-wrapper.ts:282-283` so `onToolExecutionEnd` stops unconditionally stamping `state: 'completed'` when aborted before `onToolResult`.
  5. *(From Y)* Add `session-snapshot.ts:265` downgrade guard (covering both `load()` and `saveHostOwnedSnapshot`) so a synthetic placeholder in an error snapshot never overwrites an existing real `tool_result`.
  6. *(From Y, 1-bit slice only)* Add `stopTurn?: true` on `StructuredToolResult` / `ToolExecution` → `PostToolProcessingOutput.shouldStopTurn` to decouple loop termination from `metadata.cancelled` and wording prefixes (without Y's 100-line taxonomy).
  7. *(From X)* Keep defensive `if (request.signal?.aborted)` skip on `this.broken.add(key)` in `lsp/service.ts:340`.
- **Key Rejected Alternatives**:
  - Adding `'unknown'` to `ClientViewItem['tool']['status']` (breaks `docs/CLIENT_CONTRACT.md:510` and 6 downstream consumers).
  - Adding a 100-line `packages/llm/src/epistemic-outcome.ts` 5-state/9-reason taxonomy or user-configurable cancel grace knobs (violates `AGENTS.md` minimalism / YAGNI).
  - Calling `setSessionLineageActiveEntry(..., { summarizeCurrentBranch: true })` on linear 1A Script recovery (guaranteed throw when `abandonedEntries` is empty).
  - Unconditional `SIGHUP` in `host-serve.ts` (would kill detached `KODAX_DAEMON_SERVE=1` daemons).
  - Changing `AgentActorClient.interrupt()` return type from `Promise<void>` or introducing 4 redundant metadata booleans (`neverStarted`, `interrupted`, `postProcessingAborted`, `transformFallback`).
  - Returning `finalizeCompletedProtocolResult` at `run-substrate.ts:1283` loop top instead of `throwCallerAbort` (inconsistent with `line 1628`).
  - External Hermes-style gateway supervisor or synchronous `CHECKPOINT_SPACING_MS = 0` full-session `uiHistory` rewrites.

---

## 3. Four Hard Invariants & Minimal Data Surface

1. **No Erasure Law**: Committed `assistant(tool_use)` turns are never deleted or rolled back across `history-cleanup.ts`, `Runner.run`, `toolResultBatchTransform`, or `session-snapshot.ts`.
2. **All-Siblings Settlement Law**: Concurrent/scoped/serial sibling batches settle via `Promise.allSettled` + per-call error/abort isolation; completed siblings commit before abort propagates.
3. **Control-Flow ≠ Wording Law**: Turn-stop is driven by `shouldStopTurn || abortSignal.aborted || metadata.cancelled`; projection precedence checks `outcomeUnknown || syntheticInterrupted` **before** `cancelled`.
4. **Fail-Closed Security Law**: DLP `tool:after` abort preserves `failedClosed: true` and `outputPathUpdate: null` (zero leaked secrets) while truthfully stating the tool already executed and side effects may exist.

**Minimal metadata surface** (on existing `KodaXToolResultBlock.metadata: Record<string, unknown>`):
- `cancelled?: true`
- `outcomeUnknown?: true`
- `syntheticInterrupted?: true`
- Plus loop-control bit `stopTurn?: true` on `StructuredToolResult` / `ToolExecution` → `PostToolProcessingOutput.shouldStopTurn`.

---

## 4. Ticket-by-Ticket File-Level Implementation Map (`H01`–`H06`)

```
Frontier:   H01 (1A Orphan/History/Recovery)      H02 (2A Grace/Decoupling/EDIT_INT)
                │                                      ├──► H03 (PAR_INT/No-Rollback)
                └──► H05 (0ms WAL/Event/BgShells)      └──► H04 (Remote MCP & A2A)
                                │                        │        │
                                └──────────┬─────────────┴────────┘
                                           ▼
                                  H06 (Compaction/SIGHUP/HC Matrix)
```

### `H01` — 1A Orphan Retention, History Repair & Recovery Closure (Blocked by: none)
- `packages/llm/src/constants.ts:40-41`: Update `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` to include `"may still be running"` + `"wait or stop any running work before retrying"`.
- `packages/llm/src/providers/responses-messages.ts:32-36` & `cloud-history.ts:12-16`: Emit bare `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` (drop `"Tool execution was interrupted; no result is available."`); stamp `{ syntheticInterrupted: true, outcomeUnknown: true }` in `cloud-history.ts`.
- `packages/agent/src/runtime-middleware/history-cleanup.ts:129-352`: Switch `validateAndFixToolHistory` & `cleanupIncompleteToolCalls` to retain valid-id `tool_use` and synthesize paired `tool_result` (`is_error: true`, `metadata: { syntheticInterrupted: true, outcomeUnknown: true }`); fix `cleanupIncompleteToolCalls` cross-turn scan bug (`lines 307-322`); preserve referential identity when no orphan exists and keep empty-id stripping + Kimi `{ type: 'text', text: '' }` guard.
- `packages/coding/src/agent-runtime/__contract-tests__/cap-002-history-cleanup.contract.test.ts` + `history-cleanup.test.ts`: Update `CAP-HISTORY-CLEANUP-001/003/005/006` for 1A and add `CAP-HISTORY-CLEANUP-008` (cross-turn reused ID).
- `packages/coding/src/task-engine/_internal/interrupted-run-recovery.ts:52-135, 195-215`: Split `realCount` vs `syntheticCount` in `takeMissingOperations` so synthetic placeholders never suppress richer `uiHistory` entries (`operation.result !== undefined`) while deduplicating unknown-only items; update `renderRun` wording with `"may still be running"` & `"wait or stop"`.
- `packages/coding/src/agent-runtime/middleware/session-snapshot.ts:265-285` (+ `saveHostOwnedSnapshot` atomic path): Guard `data.errorMetadata` snapshots containing synthetic placeholders from downgrading existing real `tool_result`s for the same `(turnId/outputId, tool_use_id)`.
- `packages/host/src/session/storage.ts:2850-2910`: Preserve Script visual witness under 1A linear append by writing a canonical `branch_summary` entry onto `next.lineage` with `details: { visualRecoveryObservationIds: recoveredImages }` when `next.lineage` extends linearly (avoiding `setSessionLineageActiveEntry` throw).
- `packages/host/src/client-canonical-tools.ts:32-40, 84-86`: Precedence `(!result || outcomeUnknown || syntheticInterrupted) → 'error'` before `cancelled → 'cancelled'`; fallback text = `KODAX_INTERRUPTED_TOOL_RESULT_MARKER`.

### `H02` — 2A Tiered Cancel Grace, Control-Flow Decoupling & `EDIT_INT` (Blocked by: none)
- `packages/coding/src/tools/types.ts:39-57`: Add optional `readonly stopTurn?: true` on `StructuredToolResult`.
- `packages/coding/src/agent-runtime/tool-dispatch.ts:171-266, 392, 656, 750-771, 1002-1075, 1255-1285`: Track `executionStarted?: true` (set right before `onToolExecutionStart`, after CAP-010 `getToolExecutionOverride`), `cancelled?: true`, `stopTurn?: true`; tiered cancel grace (`BASH_CANCEL_GRACE_MS = 3_000` vs `DEFAULT_CANCEL_GRACE_MS = 750`); post-`addEventListener` `signal.aborted` check + `.catch(() => undefined)` on losing `Promise.race`; use real `isToolMutation(name, runScopedToolMap(listRunScopedTools(input.ctx.extensionRuntime)))`; honest `outcomeUnknown` expiry message for started mutating tools; propagate `cancelled`/`outcomeUnknown` metadata and `PostToolProcessingOutput.shouldStopTurn`.
- `packages/coding/src/tools/bash.ts:266-288, 670..1715`: Pass `cancelled: true, stopTurn: true` only on `reason === 'cancelled'` branches; pass `outcomeUnknown: true` when `!streamsClosed` or cleanup fails; keep `[Unknown]` text free of `[Cancelled]` (`bash-cleanup.test.ts`).
- `packages/coding/src/agent-runtime/tool-cancellation.ts:101-106` & `run-substrate.ts:1283, 2761`: Widen `hasCancelledToolResult` to check `r.metadata?.cancelled === true`; add `throwCallerAbort(options.abortSignal)` at loop top (`line 1283`); compute `hasCancellation = postProcessed.shouldStopTurn || options.abortSignal?.aborted === true || hasCancelledToolResult(toolResults)` at `line 2761`. Keep `permission-gate.ts` untouched (CAP-010 preserved).
- `packages/coding/src/lsp/client.ts:47-55, 469-495` & `lsp/service.ts:95-115, 290-342`: Thread `signal?: AbortSignal` into `waitForDiagnostics` (immediate resolve + timer/listener cleanup); wrap `getClient` in `raceCallerAbort` (never abort shared `this.spawning`); skip `this.broken.add(key)` if `request.signal?.aborted`.
- `packages/coding/src/extensions/runtime.ts:306-318, 1482, 2721`: `toolAfterCancelledOutcome(payload.name)` keeps `failedClosed: true`, `outputPathUpdate: null` (zero secret leak), sets `metadata: { outcomeUnknown: true, cancelled: true }`, `stopTurn: true`, and truthfully reports execution completed while post-processing aborted.

### `H03` — Parallel Sibling Settlement & No-Rollback Transform (Blocked by: `H02`)
- `packages/agent/src/primitives/runner.ts:1440-1705`: Track `callExecutionStarted`, remove `throwIfAborted()` between `executeRunnerToolCall` and `results[index] = result`, isolate each sibling via `try/catch` + `Promise.allSettled`, fail-closed on aborted after-guardrails, replace `recoverableTranscriptBeforeToolTurn` rollback on `toolResultBatchTransform` failure with bounded `buildTransformFallbackResults` + POST-TOOL transcript attachment, and always `commitMessage` before propagating `AbortError`.
- `packages/coding/src/agent-runtime/tool-dispatch.ts:922-975`: Isolate parallel/scoped sibling tasks with per-task `try/catch` + `Promise.allSettled` so one throwing/aborted sibling never drops resolved siblings in `resultMap`.

### `H04` — Remote MCP & Subagent / External A2A Honesty (Blocked by: `H02`)
- `packages/agent/src/capabilities/mcp/transport.ts:26-35, 484-502, 695-765`: Add optional `options?: { readonly signal?: AbortSignal }` on `send()`; compose `AbortSignal.any` for SSE/Streamable HTTP POST and cancel SSE `reader.cancel()` per-request without closing the shared transport.
- `packages/agent/src/capabilities/mcp/runtime.ts:69-74, 1117, 1436-1515`: Attach `code: 'mcp_cancelled_before_send' | 'mcp_cancelled_in_flight'` onto `AbortError` (`name: 'AbortError'`); send advisory `notifications/cancelled` without the aborted per-request signal; abort per-request HTTP socket on `in_flight`.
- `packages/coding/src/tools/mcp-call.ts:84-130`, `tool-definitions.ts:729`, `agent-runtime/run-scoped-tools.ts:141-156`: Export `toolMcpCallStructured` (matching `toolBashStructured`), check `isReadOnlyMcpCall` on `in_flight`, emit `CANCELLED_TOOL_RESULT_MESSAGE` on `pre_send` and honest `outcomeUnknown: true, cancelled: true, stopTurn: true` on mutating `in_flight`.
- `packages/agent/src/actors/controller.ts:671-678, 1174-1180, 1488`: Keep `interrupt(): Promise<void>`, initialize `turnMetadata: { interruptRequested: true, stopConfirmed: false }`, add `recordInterruptedObservation` in `launch()` settlement when `abort.signal.aborted && !this.closing && generation === this.settlementGeneration` to merge partial `output`/`artifacts`/`artifactDetails` and update `stopConfirmed`.
- `packages/coding/src/tools/agent-collaboration.ts:288-300` & `agent-runtime/actor-runtime.ts:1035-1055`: Surface additive `stopConfirmed` + async settlement warning in `toolInterruptAgent`; return partial `output`/`artifacts`/`artifactDetails` on aborted `canceled` A2A tasks and include excerpts on non-completed failures.

### `H05` — 0ms Crash Recovery WAL, `event-wrapper` & `background_shells` (Blocked by: `H01`)
- `packages/host/src/runtime/event-wrapper.ts:255-285`: Stop `onToolExecutionEnd` (`line 283`) from stamping `state: 'completed'` when aborted before `onToolResult`; reflect `outcomeUnknown` / `cancelled` accurately on `onToolResult`.
- `packages/host/src/runtime/run-input-state.ts:20-38` & `runtime-interrupted-run-recovery.ts:46-75`: Add `executionFacts` to `createRunInputState`, cursor-paginate `executionFacts.service.readTools(sessionId)` (`readAllRecoveredToolFacts`), skip `prepared`/`not_executed`, reconstruct `target` from committed `tool_use` inputs (`inputTargetByCallId`), and union dead-owner `unknown`/`executing` rows into `deriveInterruptedRunEvidence`.
- `packages/coding/src/tools/background-shells.ts:245-256`: Scope empty-state wording explicitly to Session-tracked `run_in_background` commands (noting interrupted foreground/orphaned processes are outside this registry) and list up to 5 recently finished commands.

### `H06` — Compaction Unknown-Outcome Retention, POSIX `SIGHUP` & Full Matrix Closure (Blocked by: `H01`, `H03`, `H04`, `H05`)
- `packages/agent/src/session-lineage/compaction/compaction.ts:1113-1148`: Update `getAtomicBlocks` to span full `tool_use`→`tool_result` scopes (non-adjacent safe).
- `packages/agent/src/session-lineage/compaction/result-extractors.ts:77-165, 306-360`: Check `KODAX_INTERRUPTED_TOOL_RESULT_MARKER` and `/\[Unknown\]/` in `extractBashResult` before `rejectPlaceholder`; add `'[Cancelled]'` & `'[Unknown]'` to `PLACEHOLDER_PREFIXES` for grep/glob extractors.
- `packages/agent/src/session-lineage/compaction/microcompaction.ts:130-165`: Never clear results carrying `outcomeUnknown === true`, `syntheticInterrupted === true`, or `KODAX_INTERRUPTED_TOOL_RESULT_MARKER`.
- `packages/coding/src/prompts/text/agent-runtime/coding-compaction-prompts.md` (+ expected snapshots): Preserve interrupted/unknown-outcome tool calls & no-blind-retry facts.
- `src/cli/cli-host.ts:16-30`, `src/cli/host-serve.ts:388, 532-560`, `packages/repl/src/interactive/repl.ts:2185-2192`: POSIX `SIGHUP` graceful abort/shutdown, strictly gating `host-serve.ts` on `process.platform !== 'win32' && process.env.KODAX_DAEMON_SERVE !== '1'`.
- Full `HC-01`–`HC-13` Vitest matrix + `npm run test:contract` + `npm run typecheck`.

---

## 5. HarnessCheck-Inspired Deterministic Verification Matrix (`HC-01`–`HC-13`)

All tests are model-free and deterministic (strictly closing SQLite/HTTP/MCP/Host/child handles in `afterEach`/`finally` before removing temp dirs on Windows):

| ID | Ticket | Fault Cut | Verified Invariant |
|---|---|---|---|
| **HC-01** | `H01` | `ORPHAN_RETAIN` | Trailing `tool_use` (incl. reused Turn-1 ID) retained + paired synthetic `tool_result` (`outcomeUnknown`, `syntheticInterrupted`); input unmutated. |
| **HC-02** | `H05` | `SIGKILL_10MS` | `onToolExecutionStart` sync WAL in `execution-facts`, crash before 500ms `uiHistory` flush → `collectInterruptedRunEvidence` surfaces unknown op + reconstructed target; `event-wrapper` never falsely marks aborted tool `completed`. |
| **HC-03** | `H01` | `RICHER_UI_HISTORY` | Formal history has synthetic placeholder; `uiHistory` has real `resultRecorded` for `call_1` and unknown for `call_2` → `call_1` shown, `call_2` deduplicated. |
| **HC-04** | `H02` | `BASH_INT_DRAIN` | `bash` prints partial output + exits in ~1.2–1.8s on `SIGTERM` → 3000ms grace preserves partial output, `metadata.cancelled: true`, zero `iter+1` leak. |
| **HC-05** | `H02` | `BASH_CLEANUP_FAIL` | `killChildProcessTree` rejects → `[Unknown]` text without `[Cancelled]`, `outcomeUnknown: true`. |
| **HC-06** | `H02` | `GRACE_EXPIRE_MUTATING` | Uncooperative mutating (>750ms) → `[Tool Error] ... outcome is unknown`, `outcomeUnknown: true`; readonly → `[Cancelled]`; pre-start → `CANCELLED_TOOL_RESULT_MESSAGE`. Zero unhandled rejection. |
| **HC-07** | `H02` | `EDIT_INT_LSP_DLP` | (a) Abort during 5s LSP wait returns committed edit receipt in <50ms without poisoning `lsp.broken` or sibling spawn; (b) Abort during DLP `tool:after` leaks zero secret bytes, clears `outputPath`, states tool executed + `outcomeUnknown: true`. |
| **HC-08** | `H03` | `PAR_INT_MIXED` | 4-call batch (`fastRead` ok, `slowWrite` aborted, `throwingTool` err, `queuedBash` unstarted) → all 4 results committed before `AbortError` throws. |
| **HC-09** | `H03` | `TRANSFORM_FAIL_NO_ROLLBACK` | `toolResultBatchTransform` throws post-execution → bounded fallback receipts committed; POST-TOOL transcript attached (never rolled back). |
| **HC-10** | `H04` | `MCP_PRE_VS_INFLIGHT` | Pre-send abort → `CANCELLED_TOOL_RESULT_MESSAGE` (no `notifications/cancelled`); in-flight abort → per-request HTTP fetch + SSE `reader.cancel()` (sibling succeeds!), advisory `notifications/cancelled`, mutating → `outcomeUnknown: true`. |
| **HC-11** | `H04` | `A2A_CANCEL_PARTIAL` | Aborted A2A task with partial `output`+`artifacts` persisted via `recordInterruptedObservation`; `interrupt_agent` returns `stopConfirmed: false` + warning note. |
| **HC-12** | `H01`/`H06` | `COMPACT_AND_WITNESS` | (a) `getAtomicBlocks` keeps non-adjacent scoped pairs atomic; (b) `microcompact` skips `outcomeUnknown`; (c) `extractBashResult` reads `[Unknown]`/`MARKER` before `rejectPlaceholder`; (d) `storage.ts` writes linear `branch_summary` witness without throwing; (e) `session-snapshot.ts` never downgrades real `tool_result` to synthetic. |
| **HC-13** | `H06` | `SIGHUP_POSIX` | Foreground `host-serve` shuts down cleanly on `SIGHUP`; `KODAX_DAEMON_SERVE=1` detached daemon ignores `SIGHUP`. |
