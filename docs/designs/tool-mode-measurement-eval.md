# Tool-mode measurement eval

Status: approved by the owner 2026-12-06.

- r1 ran capture and the pilot in the shared checkout, at 485b4f38e. That tree
  included a peer session's uncommitted edits. Before the panel, the
  source-digest guard stopped the run when the peer changed a file, so r1 is
  superseded. Its pilot (18 cells, $0.03) found code_mode used Script in 0 of
  6 cells.
- r2 reruns everything in a detached worktree at a fixed commit, so concurrent
  edits cannot reach it.
Follows FEATURE_330 (ADR-101). Its C6 eval found code_mode non-inferior with no
measured gain, but its multi-step case was local file lookup. Bash already does
that well. This eval asks about the tasks where a Script cell can win.

## Decisions it feeds

1. Should the REPL expose `/tool-mode` and `--tool-mode`? Today only the SDK
   sets `toolMode`.
2. Should any surface default to code_mode? The default stays direct unless the
   evidence is clear.
3. Should code_mode_only be retired? If it never beats code_mode, legacy
   `script` maps to code_mode. That needs a separate check that Space and KBot
   do not rely on script mode.

## Why Layer 1 cannot answer

The code paths are proven. Script runs in code_mode: in C6, ds/flash used
`script_exec` in 4/4 multi cells, and leaves executed in-cell. Issue 472 closed
the endRun and handoff gaps. The open question is behavioral: does a model given
each surface finish real multi-call tasks more correctly, in fewer rounds, or
with less context? Only model runs answer it.

## Evidence base (local logs, no API calls)

The source is a read-only scan of KodaX (6,164 turns), Claude Code (2,185) and
Codex (15,967) session logs. The report is local:
`%TEMP%/kodax-eval-dumps/tool-mode-logs/report.md`. What drives the case
choice:

- Bash already covers local multi-step work: 25% of bash calls are small
  programs. A Script cell adds value only where bash cannot reach the tool:
  web tools, MCP and Host-lent tools.
- Big results are mostly waste: 44–63% of results over 10 KB have under 5% of
  their content used later. Filtering in a cell keeps that out of context.
- Models rarely batch on their own. Codex cells average 1.13 ops per round
  against 0.86–0.91 direct; 21% of cells make two or more inner calls and 12%
  use `Promise.all`. A cell harness alone may not cut rounds, so rounds are
  measured rather than assumed.
- KodaX `web_fetch` fails 19% of the time. Fallback handling is a real shape.

Fixtures are synthesized from these shapes. No raw log content goes into a
fixture or to a provider.

## Cases

Every fixture is a tool-level mock. A tool keeps its production name,
description bytes and schema; only the eval harness swaps its handler. The
mocks are never localhost servers, because `curl` would make the task
bash-solvable. The swap must sit on the real execution path, so native calls
and Script leaves get the same structured result. The `tool:before` override
cannot serve, because the gate treats its string as a denial.

| ID | Shape | Oracle |
|---|---|---|
| A1 | `web_search` → fetch the top 3 → extract a field from each | exact 3-row table; one result is a distractor |
| A3 | fetch 7 pages; 2 fail, and 1 of those has a mirror | 6 answers, plus the dead page reported |
| A7 | one tool returns a ~240 KB JSON; the matches sit past 40 KB | exact 4 ids |
| A9 | 6 Host-lent tool calls whose inputs come from one lookup | exact call set and payloads |
| B5 | aggregate over a large `grep` result | exact counts (bash is the in-cell control) |
| C2 | one bash command answers it | correct answer; a Script detour is a cost |

A1, A3 and A7 also cover A2/A4 (fan-out fetch, follow links) closely enough for
this decision. MCP (A5/A6) is left out because MCP is rare in the logs (1,020
calls). A9 tests the owner's embedder point: Host tools must stay usable and
keep their meaning in a cell.

## Arms, models, samples

- Arms: direct, code_mode, code_mode_only. All three use product bytes,
  captured from the real managed Runtime as in C6.
- code_mode_only runs as shipped, with two known handicaps: it embeds the
  internal `sideEffect` field, and it keeps `bash` and the `tool_call` bridge
  native. It is not fixed first, because fixing a mode we may retire is wasted
  work. If it wins or comes close, fix it and rerun only its cells.
- Models: glm-5.3-flash, deepseek-flash, kimi-for-coding (the owner's pool).
- Pilot: ds/flash and kimi × 3 arms × A1, A7, C2 × 1 sample = 18 cells. These
  two models bracket behavior: ds used Script and kimi never did.
- Panel: 3 models × 3 arms × 6 cases × 2 samples = 108 cells. Pilot raw is
  reused, never regenerated.

## Why the loop is model-driven

The guidelines want Layer 3 on a fixed call graph. Here the variable under test
is how the model sequences its own calls, and a fixed graph would erase it. As
in C6 r2:

- Tool results are deterministic functions of the call.
- The harness owns termination.
- The round cap is a frozen limit, and hitting it is recorded as an outcome,
  not retried.

The cap is 8 rounds, longer than r2's 5. Direct needs at least 3 rounds on A1
and A3 (search, parallel fetch, answer), and a cap near that minimum would
score direct as a cap failure by design. 8 leaves room for one retry plus the
answer.

## Observations

Recorded per cell:

- **Correctness against the oracle.** Mechanical, with a main-session spot
  check.
- **Model rounds.**
- **Whole-task tokens.** Input and output summed over all rounds, from provider
  usage.
- **Peak request size.** This captures the context saved by in-cell filtering.
- **Script use.** Cells, inner calls, `Promise.all`.
- **Tool errors.**
- **Cap hits.**

If a provider reports no usage, that cell supports no token claim.

## Pre-registered rubric

The main session reviews blinded arm pairs per case, then unblinds.

- **code_mode wins** if, on Tier A, it is at least as correct as direct, and
  materially cheaper in whole-task tokens or rounds, on at least 2 of 3 models.
  Also, C2 must show no harm. As a guide (not a gate), about 25% fewer tokens
  or one round fewer counts as material.
- **Tie:** keep direct as default, keep `/tool-mode` out of the REPL, and keep
  code_mode as an SDK opt-in.
- **code_mode_only** is kept only if it beats code_mode somewhere material.
  Otherwise, recommend retirement.

Per-model and per-case results are always reported. Regressions are attributed
to one of: eval-design, provider-noise, mode-surface, or inconclusive.

## Budget and limits (frozen per revision)

| Limit | Pilot | Panel |
|---|---|---|
| maxProviderCalls | 150 | 900 |
| maxCallsPerCell / maxRoundsPerCell | 8 / 8 | 8 / 8 |
| maxOutputTokensPerCall | 4,096 | 4,096 |
| maxTotalTokens | 4 M | 25 M |
| maxExternalSpendUsd | 1 | 5 |

- Concurrency is one in-flight call per provider; providers run in parallel.
- Request timeout is the C6 value.
- Raw output goes to `%TEMP%/kodax-eval-dumps/tool-mode-measurement/` per cell:
  request hashes, assistant text, tool calls, results and usage.
- Runs use a temp KodaX home only.
- The driver is `tests/tool-mode-measurement.eval.ts`, built on the C6 support
  module (Ledger, freeze, liveCall, runSession).
- Stop at the pilot if the cases do not separate the arms. For example, if all
  arms fail A7, or every arm calls one tool per round everywhere, the eval is
  `eval-invalid` until the cases are fixed.

## After the run

The decision goes to ADR-101 as an evidence amendment. Rerun steps go to the
v0.8.0 test guide. This record is then deleted.
