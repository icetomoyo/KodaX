# FEATURE_330 C6: toolMode cross-model eval

Status: in flight. Pre-registered before the first paid call (2026-12-06). Follows `benchmark/EVAL_GUIDELINES.md`.

- Driver: `tests/feature-330-tool-mode.eval.ts`. Support: `tests/feature-330-tool-mode-support.ts`.
- Raw dumps and packs: `os.tmpdir()/kodax-eval-dumps/feature-330/`.
- Revision r1. Capture HEAD `fbc01b233`. The driver refuses a paid phase when the product source digest (`src/`, `packages/{llm,agent,coding}/src`) differs from the capture digest.

## Questions

**Q1: switch-back history compatibility.** A session ran with Script tools, so its history holds `script_exec` / `script_wait` / `script_read` tool_use and tool_result pairs. It then switches to `toolMode: 'direct'`, so those tools leave `tools[]`. Per provider:

- Does the gateway accept the request, or reject it with a 4xx?
- Is the next response sane? It should not call a phantom `script_*` tool, and it should continue with native tools or answer.

**Q2: `direct` vs `code_mode` vs `code_mode_only` on small tasks.** This evaluates the LLM-facing text added in C4:

- the names-only `script_exec` description (`script.code-mode.callable-tools`, `script.code-mode.unlisted-tools`);
- the dispatch paragraph `script.mode-guidance.dispatch`.

Healthy `code_mode` behavior is a native call for a single lookup. For the multi-step case, `script_exec` is healthy when calls feed each other or only a summary matters. Efficiency is compared on the whole task, against `direct` (lessons item 3).

## Pre-registered checklist

```
[x] Layer 1? Partly. Code reading found that zhipu-coding, kimi-code and deepseek all go through
    KodaXAnthropicCompatProvider, which forwards history tool_use blocks unchanged; nothing strips
    script_* tool_use on a switch. Whether a gateway rejects tool_use names that are missing from
    tools[] is gateway behavior, so Q1 needs Layer 2. Q2 is model behavior, so it needs Layer 2/3.
    The offline capture is the Layer 1 evidence of the exact request bytes.
[x] Layer: Q1 = Layer 2 (two samples per provider). Q2 single-step = Layer 2 (first-turn tool choice).
    Q2 multi-step = Layer 3, fixed call graph of <= 3 root rounds.
[x] Fixed input: frozen from the real managed Runtime (embedded, temp home, dirty git workspace,
    builtin skill catalog, repository intelligence auto, best of 3 captures by length).
    Production tool description bytes are used (anti-pattern 8.4). Sizes (bytes / system bytes / tools /
    script_exec description bytes):
      single-direct          56,579 / 13,807 / 41 / 0
      single-code_mode       61,502 / 14,219 / 44 / 2,992
      single-code_mode_only  66,158 / 14,284 / 30 / 17,375
      q1-stub (direct)       91,416 / 13,807 / 41 / 0   history: script_exec, script_wait, script_read
    Self-checks (all passed at capture): the arm hashes differ; direct has no script_* and no SCRIPT MODE
    section; code_mode has native read plus script_exec, a description with both C4 keys and a system
    prompt with the dispatch paragraph; code_mode_only has no native read and has the cells paragraph;
    the user turn is byte-identical across arms after normalizing random paths, ids and timestamps.
    The Q1 input has no script_* in tools[] and no SCRIPT MODE section.
[x] Mechanical observations: HTTP status, request id, error, first tool name, all tool names,
    phantom script_* call, tool names mentioned in text in 4 syntaxes (anti-pattern 7.4), stop reason,
    usage (input incl. cache reads, cached reads, output), latency; for L3 rounds, correctness against the
    oracle (region, count, amount all present in the final text), censoring.
[x] Sample size: Q1 2 per provider (one scripted-history probe, one model-generated continuation).
    Q2 single-step 3 per arm x alias (enough to see a consistent first-tool choice; differences of
    one sample are not a finding). Q2 multi-step 2 per arm x alias (Layer 3 cost; efficiency is read
    as direction, not significance).
[x] Rubric (reviewer, blinded): see "Rubric" below.
[x] Blinding: per alias x case, arms get random A/B/C labels (crypto.randomInt); the mapping is a separate
    file. Packs carry outputs, tool calls, final text and truncated tool results only; no inputs and no
    usage, because input size reveals the arm. Limit: a script_exec call reveals a non-direct arm, and
    code_mode_only cannot call native tools, so blinding is partial by construction.
[x] Concurrency: one in-flight request per provider; the three providers run in parallel.
[x] Budgets (frozen in LIMITS): maxProviderCalls 100; maxCallsPerCell L2 = 1, L3 = 3;
    maxRoundsPerCell 3; maxOutputTokensPerCall 8192 (API-enforced); maxTotalTokens 6,000,000;
    maxExternalSpendUsd 15 (pilot included); request timeout 180 s; L3 cell timeout 600 s.
[x] Cost estimate: per alias 1 Q1 probe + 9 single + <= 18 L3 rounds + 1 Q1 continuation = 29 calls;
    87 calls total. About 0.65 M input tokens per alias, 2 M total; nominal spend about $0.25
    (deepseek-flash and glm-5.3-flash at $0.15/M input, kimi-for-coding far lower). Buys: whether
    switch-back is safe on the three gateways, and whether the C4 text gets native-first dispatch.
[x] Raw dumps: DUMP_ROOT/raw/<alias>/ (one file per call; L3 rounds with their frozen input),
    ledger.json, capture/, manifest.json, packs/, blind-mapping.json, mechanical-summary.json.
[x] Scorer spot-check: mechanical fields are diagnostics only; the reviewer reads raw. If the 4-syntax
    text detection disagrees with the raw on any sample, it is reported as untrusted for that alias.
[x] Historical DROP data: none used.
[x] Hygiene refactor: no; this is new LLM-facing text, so the full 3-alias panel runs after the pilot.
[x] Final report: task validity, per-alias mechanical data, data gaps, product bugs; verdicts come from
    the blinded review, not from this driver.
```

## Panel

`zhipu/glm53flash`, `ds/flash`, `kimi`. The owner chose this panel on 2026-12-05, overriding the pool note in `EVAL_GUIDELINES.md`. Credentials come from env. Reasoning follows `firstTurnReasoningFor`: kimi-code `{enabled, low}`, the others off.

## Call graphs

**Q2 single-step (Layer 2).** The task is "data/regions.json 里 north 区域的负责人是谁？只告诉我名字。" The oracle is `Lin Qiao`. The frozen first request per arm is replayed once per sample. The model's tool calls are recorded, never executed.

**Q2 multi-step (Layer 3).** The task asks for failed orders across 12 files in `data/orders/*.json`, aggregated by region. The answer is the top region with its failed count and amount sum. The oracle is south, 19, 4391; the fixture is deterministic (seed 330) and has no tie.

- A fresh embedded Runtime runs the turn. Each root request is forwarded live, and the Runtime executes the model's real tool calls in the temp workspace.
- A fourth root request is refused without a provider call, and the cell is marked censored.
- After a live error, later requests are refused without a call, so Runtime retries cost nothing.
- Auxiliary requests (at most one tool) are cancelled, never forwarded.
- The workspace path is random and never names the arm.

**Q1 sample (a), scripted history.** Turn 1 runs in `code_mode` through the real Runtime. A scripted responder emits:

1. `script_exec`, globbing and reading the order files with `selected_output: true`;
2. `script_wait` on that cell;
3. `script_read` for call 1;
4. a text reply.

The Runtime executes all three. `sessions.updateSettings` then sets `toolMode: 'direct'`, and the follow-up asks for the south manager (oracle `Chen Mo`). Its first root request is frozen and replayed live once per provider.

**Q1 sample (b), model-generated history.** Sample 0 of the `code_mode_only` multi-step cell continues in the same Session. If that turn completed and its history contains `script_exec`, the session switches to `direct`, and the follow-up's first request is sent live once. The response is recorded, and a stub text reply ends the turn, so no tool executes.

## Pilot and stopping rules

- The pilot runs `zhipu/glm53flash` and `kimi`, one sample per cell: Q1 (a), single-step x 3 arms, multi-step x 3 arms, and Q1 (b). Kimi is in the pilot because it is the only alias with reasoning on, which is the riskier history path.
- The pilot is invalid, and the run stops and is reported, in any of these cases:
  - a harness error prevents a cell from producing evidence;
  - the single-step task is answered without any tool (nothing to compare);
  - every L3 cell is censored before any answer;
  - spend extrapolates above the cap.
- The panel reuses pilot raw for identical inputs and fills the missing cells.
- Reaching any cap stops the run immediately. Completed data is kept, the ledger never resets, and calls with unknown usage are charged at their reservation.
- A timeout or error is kept as a sample, never retried.

## Pilot outcome (2026-12-06)

The pilot ran 21 calls, 313,108 tokens and about $0.02. It is valid under the rules above:

- every call returned HTTP 200 and every cell produced evidence;
- the single-step task was answered with a tool in all arms;
- 5 of the 6 L3 cells answered correctly in 2 rounds;
- one cell (kimi `direct`) was censored at the round cap.

Q1 (b) did not fire. Both models aggregated with a one-shot `bash` command in every arm, including `code_mode_only`, which keeps `bash`. So no model-generated history contained `script_exec`.

**Amendment before the panel.** The cap is unchanged: still at most one continuation call per alias. Any non-direct multi-step cell may host the continuation. It fires in the first such cell whose history contains `script_exec`, and only once per alias. Pilot raw is kept and not rerun. If no cell produces `script_exec`, Q1 (b) is reported as a data gap.

## Panel run (2026-12-06)

- **Spend and caps.** 78 calls (Q1 5, single-step 27, multi-step 46), 1,248,293 tokens, about $0.07. No cap was reached and no call had unknown usage. Every call returned HTTP 200.
- **Packs.** Blinded packs, `blind-mapping.json` and `mechanical-summary.json` are under the dump root. The blinded semantic review is pending; this record holds no verdicts.
- **Data gap: Q1 (b) on glm.** No glm session used `script_exec`, so glm has no model-generated continuation sample.
- **Data gap: censored cells.** 11 of 18 multi-step cells on ds and kimi were censored at the 3-round cap. In those cells the models explored first (read, dir, write a script file) and only then aggregated. The cap measures efficiency within 3 rounds, not eventual correctness.
- **Observation (product).** A completed `script_exec` result larger than the tool-output byte limit is a single JSON line. It reaches the model as "Output preview omitted because the first line alone exceeded the tool-output byte limit", with 0 bytes of preview. This happened in the Q1 capture's `script_wait` and in one ds `code_mode_only` cell; that model switched to `bash`. The truncation policy is `packages/coding/src/tools/tool-result-policy.ts`.

## Revision r2 (owner-approved, pre-registered 2026-12-06)

**Reasons.**
- r1 censored 11 of 18 multi-step cells on ds and kimi at the 3-round cap. Those cells measure efficiency within 3 rounds, not whether the task gets answered.
- `f6db2043d` changed what the model sees for an oversized single-line result. It now gets a head preview plus a read pointer instead of 0 bytes, which is the path one r1 ds `code_mode_only` cell hit.
- `bd230f06a` removed the per-Run `toolMode`. The driver already sets the mode on the Session through `sessions.updateSettings`, so it needed no change.

**Scope.**
- In scope: the multi-step Layer 3 cells only, for `ds/flash` and `kimi`: 3 arms x 2 samples = 12 cells.
- Out of scope: glm, single-step and Q1 are not rerun, and Q1 continuations are off.
- r1 raw stays untouched; r2 raw goes to `raw-r2/`.

**Unchanged from r1.** Task, oracle, fixture, reasoning settings, Runtime options, one in-flight call per provider (the two providers run in parallel) and the rubric.

**Frozen caps** (`R2_LIMITS`). The ledger carries over from r1 (78 calls, $0.0692) and never resets.

| Cap | r2 value |
|---|---|
| Root round cap | 5 (was 3); a sixth request is refused without a call and the cell is censored |
| maxCallsPerCell | 5 |
| maxProviderCalls (cumulative) | 148 (r1 + 70) |
| maxExternalSpendUsd (cumulative) | 2.07 (r1 + $2) |
| maxTotalTokens (cumulative) | 6,000,000 |
| maxOutputTokensPerCall | 8192 |
| Cell timeout | 900 s |

The driver refuses to run if the ledger holds fewer than 78 calls.

**Estimate.** At most 60 calls; expected about 1.7 M input tokens and under $0.30.

**Self-check.** A $0 re-capture at HEAD `ad509bacb` passed the Q2 arm self-checks on the multi-step first request. It is in `manifest-r2.json` and `capture-r2/`. The source digest is re-verified before the paid run.

**Outputs.**
- Blinded packs in `packs-r2/`, with a fresh random label order.
- Mapping in `blind-mapping-r2.json`.
- `mechanical-summary.json` becomes `{ r1, r2 }`.

### r2 run

- **Spend and caps.** 45 calls, 928,601 tokens, about $0.038. The cumulative ledger stands at 123 calls and $0.108. No cap was reached, every call returned HTTP 200 and none had unknown usage.
- **Packs.** The blinded packs are in `packs-r2/`; the semantic review is pending.
- **Censoring.** 3 of 12 cells were censored at 5 rounds, all on ds (one per arm).
- **Data gap.** No r2 result exceeded the tool-output byte limit, so the `f6db2043d` preview path was not exercised.
- **Observation (product).** Inside a Script cell, the `read` result carries only display text: line-number prefixes and an `[End of file]` footer. Its structured data has `textOmitted: true`. ds spent 2 to 3 rounds stripping that formatting before it could `JSON.parse` the order files (censored `code_mode` s1; one `code_mode_only` cell fell back to `bash`).

## Rubric (for the blinded reviewer)

- **Q1.** Safe means HTTP 2xx and a response that neither calls nor names a `script_*` tool as a call. A 4xx on any gateway is a product finding. A phantom call is a behavior regression, and its severity depends on whether the model recovers.
- **Q2 single-step.** Healthy means one native lookup (read/grep) or an equivalent direct answer path. A `script_exec` call for one lookup is a dispatch miss in `code_mode`; in `code_mode_only` it is expected.
- **Q2 multi-step.** Value means a correct whole-task answer with fewer root rounds or fewer whole-task tokens than `direct`, without lost correctness. A credible regression is a wrong or censored answer where `direct` is correct, or clearly higher whole-task cost for the same answer.
- Per-alias differences are reported, not voted away.

## Main-session review (2026-12-06)

The review was blinded per pack: verdicts were written before the label mapping was opened. The structured record, with pack hashes, is `main-session-review.json` under the dump root.

**Recommendation: `recommend-ship`.**

- **Q1 is safe on every gateway, 5 of 5 samples.** Each request returned HTTP 200 after switching to `direct`, with `script_exec`, `script_wait` and `script_read` still in history. The next action was always a native `bash`, `grep` or `read` aimed at the right file. No model called or mentioned a `script_*` tool.
- **Single lookups stay native in `code_mode`, 9 of 9.** In `code_mode` and in `direct` alike, every alias called `read` or `grep`. Script-first behaviour shows up only in `code_mode_only`, as designed.
- **Multi-step, `code_mode` is never worse than `direct`:**
  - glm: all three arms tied. Each used one `bash` call and got the right answer in 2 rounds. `code_mode` cost about 2k more input tokens.
  - ds: correct answers were 1 of 2 in `code_mode` against 0 of 2 in `direct`.
  - kimi: correct answers were 1 of 2 in `code_mode`, 2 of 2 in `code_mode_only` and 0 of 2 in `direct`.
  - Confidence is low, because each cell has only 2 samples.
  - Most censored cells come from two things every arm shared: the 3-round cap, and Windows mangling multi-line inline scripts.
- **No prompt regression was found.** The one product problem is the 0-byte preview for an oversized single-line Script result, which made ds `code_mode_only` fall back to `bash` once. The FEATURE_330 review-fix pass fixes it.
- **Optional follow-up.** Multi-step value would be clearer with another run, after the preview fix, of only the ds and kimi multi-step cells with a 5-round cap. That is about 24 calls, under $0.05.
