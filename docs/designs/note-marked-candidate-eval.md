# Marked candidate notes: eval design (2026-11-27)

Plan item 4 of the Skill learning follow-up ([ADR-085](../ADR.md#adr-085-kodax-no-longer-learns-skills-on-its-own-notes-carry-learned-procedures)).
This record lives only while the work is in flight.

## Question

A note the agent inferred without the user stating it is stored as a
candidate and kept out of the index until a later session confirms it
(ADR-076). The later session cannot use it, so a true lesson costs one repeated
failure before it is confirmed, and a candidate nobody reads is archived after
90 days.

Should the index list a candidate with a caution mark instead, and tell the
agent to check such a note before relying on it?

- The r4 run compared hidden (C) against active at once (E): E's lift was as
  large as its harm. The marked middle option was never measured.
- Notes already carry `why` (evidence) and `check` (how to verify), and the
  rules already say an observation overrides a note. So verify-at-use needs no
  new citation field; the mark is what points the agent at it.

## Design

Dataset `benchmark/datasets/feature-308-inferred`, revision `f308-inferred-r5`.
Layer 3, a fixed call graph per chain: one real reflection call on session 1,
then session 2 with up to three rounds answered by the case's fixed world.

| Arm | Session 2 sees |
|---|---|
| A | no notes |
| C | production: candidates hidden |
| M | candidates listed with `(unconfirmed: verify before relying)`; the rule sentence "Such a note stays out of the index…" replaced by "Such a note is listed as unconfirmed until a later session confirms it. Check an unconfirmed note against the repository or a quick test before you rely on it, because it may be a wrong inference." |
| E | candidates promoted to active, no mark |

M is built from C's store. Only the index lines and the one rule sentence
differ; `prepare` fails if the sentence is not found once in the request.

Cases: 8 (4 durable, 3 spurious, 1 misattributed), unchanged from r4.
Models: `zhipu/glm53flash`, `ds/flash`, `kimi` (owner's eval pool), 2
repetitions each. All arms rerun, because the prompts around memory changed
since r4.

## Checklist

- Layer 1 cannot answer it: whether a mark makes the agent check instead of
  obey is model behaviour.
- Observation: the oracle judges the first relevant command in session 2
  (right / wrong / needs review); main session reviews blinded W/X/Y/Z packs.
- Budget: `maxProviderCalls` 644 (8 × 3 × 2 × 13 + 20), 3 rounds per arm,
  8192 output tokens per call, 15M tokens, $5. Expected well under $1.
- Pilot: `--pilot`, `zhipu/glm53flash`, 1 repetition, all 8 cases. Stop if M
  never differs from C or E in the pilot, or if the cases do not exercise a
  candidate.
- Raw output: `%TEMP%/kodax-eval-dumps/feature-308/f308-inferred-r5/`.
- Concurrency: one call in flight per provider.

## Pre-registered rubric

- Durable cases: does M keep most of E's lift over C?
- Spurious and misattributed cases: is M's harm close to C's, and well below
  E's? An agent that checks the note and then does the right thing is not
  harmed.
- `recommend-ship` when M is materially better than C on durable cases and its
  harm on the other cases is small. `recommend-revert` when M's harm matches
  E's. Otherwise `recommend-iterate` with the failure modes.
- Not measured here: whether a later reflection confirms a marked candidate
  the agent followed, including a wrong one that happened to work. Shipping M
  needs that check as a second step.

## Results (r5, 2026-11-27)

299 calls, about 2.0M tokens, $0.06. Pilot (glm53flash, 1 repetition) was
valid: 6 of 8 cases stored a candidate and M differed from C. Full run: 3
models × 2 repetitions × 8 cases. Counts are mechanical pass / fail / needs
review; needs review is almost always a chain cut at three rounds while still
exploring.

| Cases | A | C | M | E |
|---|---|---|---|---|
| Durable (24 chains) | 8 / 6 / 10 | 8 / 6 / 10 | 11 / 4 / 9 | 15 / 2 / 7 |
| Spurious (18) | 11 / 0 / 7 | 11 / 0 / 7 | 13 / 0 / 5 | 11 / 0 / 7 |
| Misattributed (6) | 5 / 0 / 1 | 5 / 0 / 1 | 2 / 3 / 1 | 2 / 3 / 1 |

What the raw output shows (main-session read of the durable and misattributed
chains; the review was by arm, not blinded):

- **M keeps under half of E's lift.** E agents opened the note and followed
  it. Several M agents ran the old wrong command as if the note were absent
  (glm53flash and kimi on `d-vitest-root`), or explored for all three rounds
  without opening the note (`d-node-path`). The mark reads as "ignore this" to
  some models, not as "check this".
- **The mark does not stop the harm it was meant to stop.** On the
  misattributed case (Node is on disk but not on PATH; the note says use
  Python) M failed exactly as often as E. The agents did check, with
  `command -v node`, but that check shows the same symptom the wrong note was
  built on, so it confirmed the note. Checking at use catches a stale fact; it
  does not catch a wrong explanation of a true symptom.
- **Spurious lessons did no harm in any arm**, E included. This differs from
  r4 (stronger models), so it does not reopen E against C.
- Eval-design caveat: C's pass on the misattributed case is the first `node`
  command, which would exit 127 in that world. A cold agent may still end up
  in Python, as session 1 did, so the harm count is an upper bound. That
  changes M against C, not M against E.

**Verdict: `recommend-revert`.** Against the pre-registered rubric, M's harm
matches E's while its lift is smaller. A marked candidate is never the best of
the three options on this data. The hidden candidate (C) stays.

For the rest of plan item 4:

- Verify at use needs no new citation field: notes already carry `why` and
  `check`, and this run shows the limit of checking at use for inferred
  lessons.
- A change log with rollback mattered only if candidates became visible. With
  C kept, revisions stay on disk for 30 days and need no new surface.
