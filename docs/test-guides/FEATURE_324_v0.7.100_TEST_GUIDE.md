# FEATURE_324 TUI v2 interface — test guide

The REPL is a v2 Host client. Its PTY acceptance checks Host facts over the v2 Host protocol, and a
scripted task captures the screen in fullscreen and inline modes for review.

## PTY acceptance

`npm run test:repl-pty:built` drives the built CLI in a real PTY (Ink and classic) and reads Host
facts as a second v2 client (`ensureKodaXHostClient`). Setup, flags and artifacts are in
[FEATURE_298 "Windows 终端验收"](FEATURE_298_v0.7.97_TEST_GUIDE.md#windows-终端验收).

v2 keeps no per-Session `agentMode`, `thinking` or `reasoningMode`: AMA is the only agent mode and
`effort` carries reasoning. The suite checks those three in the saved configuration only, and checks
`/agent-mode ama` by the terminal's confirmation.

## Screen capture: "坦克对战"

```powershell
npm run build
npm install --prefix "$env:TEMP/kodax-acceptance-tools" --no-audit --no-fund node-pty@1.1.0 @xterm/headless@5.5.0 @xterm/addon-unicode11@0.9.0
$env:KODAX_CAPTURE_CHROME = "C:\Program Files\Google\Chrome\Application\chrome.exe"   # optional, for PNGs
npm run test:repl-tui-capture:built
```

`KODAX_ACCEPTANCE_TOOLS` points at another directory holding those `node_modules`.

The script runs one scripted task against a local fake provider: reasoning, todos, file reads, a
held reply, a write and an edit, two questions, then a streamed final answer. It runs twice, in
fullscreen and with `KODAX_FULLSCREEN=0` (inline). Each run uses its own temporary Home.

Stages, in order: `welcome`, `run`, `run-typing`, `ask`, `ask-2`, `ask-submit`, `live`, `done`. A failed run
also saves `error`. Each stage writes `<mode>-<stage>.txt`, `.ansi` and `.html` into the
`Artifacts:` directory printed at start and end. With `KODAX_CAPTURE_CHROME` set and
`playwright-core` installed, it also writes a `.png` per stage. Without them it prints one
"PNG skipped" line.

The script also checks over the v2 Host protocol that the two questions reach the Host as one
`question_multi` interaction. It checks that the Run completes with the final answer in the
Session view. `results.json` holds the pass or failure of each mode.

What to review in the images: the welcome banner and footer, live tool rows and todo list while the
reply is held, the draft typed during a Run, both question pages, the streaming final answer and
the settled transcript, in both modes.

## Tool digests

In the settled transcript, the reads read `◆ Explored 1 search, read 2 files`, the write and edit
read `◆ Edited 2 files +10 -1`, and no todo tool has a line of its own.

By hand, in a real session that reads, edits and runs a failing command:

1. A failing command shows `✗ Ran <command>` in red with its last three output lines under it,
   without expanding.
2. Ctrl+O, select a digest, press V: an Explored digest lists `Read <path>` and `Search "<pattern>"`;
   an Edited digest lists each file with its line counts, then the diff and each command's output.
3. Paths inside the working directory show relative to it; clicking one in a terminal with OSC 8
   (Windows Terminal, iTerm2, WezTerm) opens the file.
4. Ctrl+O show-all expands every digest with full diffs and output.

## Thinking

In the settled transcript of the capture, the reasoning reads `› Thought for N.Ns` on one line, with
no reasoning text under it.

By hand, with a model that thinks:

1. While it thinks, the line reads `› Thinking`; when the answer or a tool call starts, it turns into
   `› Thought for N.Ns`.
2. Ctrl+O, select the line, press V: the reasoning shows under it in dim italics. Show-all expands
   every thinking line.
3. After the Host restarts, earlier thinking reads `› Thought` without a time.

## Shell chrome

In the capture, `welcome` has no top bar and no key line. From `run` on:

- Fullscreen's first row reads the Session title (when the Host has one), `│`, the working directory
  with `~` for home, and the context used out of the window at the right, such as `41k / 1.0M`.
  A live worker's count reads `worker 9.0k / 32k`.
- The composer is a rounded box. Its bottom border ends in `model · effort · mode`, with an effort of
  off left out.
- The line under it reads `Enter:send │ Ctrl+O:transcript │ ?:shortcuts` when idle and
  `Enter:queue │ Shift+Tab:mode │ Ctrl+C:stop │ Ctrl+O:transcript` during the Run. Inline has no
  top bar, so the context count sits at the right end of this line.
- No status bar row is left below the composer.

By hand:

1. Press `?`: the last section names `provider/model` and `session <id>`, then `/status for the rest`.
2. In a long Session, once the context passes 80% of the auto-compaction trigger, a dim
   `N% until auto-compact` note sits right-aligned above the composer; at 0% it turns yellow.

## Activity line, queued inputs and Run summary

In the capture, from `run` on, one line sits above the composer during the Run: a spinner, the
current step with its own clock (`Reading src/a.ts… 3.2s`), and at the right the Run's clock and
received tokens (`2m 15s · ↓41k`). A managed Run puts its round and work budget before the clock
(`Round 2/4 · …`). No `[AMA Worker]` row or `[Tools]` header is left. A long step, such as a whole
command line, ends in one `…` and keeps both clocks. In `done`, the last line of the Run reads
`◆ Worked for <time> · <model> · ↓<tokens>`.

By hand:

1. Ask for a command that prints a line every half second for ten seconds. While it runs, fullscreen
   and inline both show its last three lines under the activity line, after a `…` row, behind a
   blue `│`. The lines go away when the command ends and leave nothing in the inline scrollback.
2. Type a follow-up and press Enter during the Run. It shows as a dim `❯ <text>` line above the
   composer with `↑ pull all into editor · Esc drops latest` under it. No `Queue N` label shows.
3. Press `Ctrl+C` during a Run. Its summary line ends in `interrupted`.
4. Compaction, retries and command results show as a dim `◆` line in the transcript.
5. When the Host reports a sandbox problem, the key line starts with that notice, then `│` and
   the keys. No separate notice row shows above the composer.
6. Attach a second client to the Session, or page back through history: Runs it did not follow
   have no summary line.

## Interaction card (questions, permissions, plan approval and work budget)

In the capture, `ask`, `ask-2` and `ask-submit` replace the composer with one blue-bordered card in
both fullscreen and inline modes:

- In the transcript, `ask_user_question` renders as a single `● Ask 2 questions` (settled `◆ Ask 2
  questions`) line with no raw JSON arguments.
- Above the card, the activity line reads `◆ Waiting for 2 answers…` with no legacy `"Interaction
  active"` overlay at the top of the screen.
- Multi-question cards show one tab per question (`关卡难度`, `地图大小`) plus a trailing `Submit`
  tab; answered tabs show `✓`. Options are numbered `1`–`9` with `(●)` / `(○)`, bold labels, dim
  descriptions, highlight band on the focused option, and `z` (`Other…`) for inline custom input.
- Answering the last question moves to `Submit` (`Review & submit`), which summarizes every answer
  and submits on `Enter` or `1`; the key line updates to `Enter:submit │ ←→:review │ Esc:cancel`.

By hand:

1. Press `z` on a question option: an inline `❯ ` editor opens inside the card; `Esc` returns to the
   option list without cancelling the question; `Enter` records the custom text and advances.
2. Switch between question tabs with `←`/`→` and `Tab`/`Shift+Tab`; trying to submit with an
   unanswered question displays an inline error naming the missing tab.
3. Trigger a permission approval (e.g. a bash command requiring confirmation): the same card replaces
   the composer with numbered `Allow once` (`y`), optional session/always grants (`s`/`a`), and
   `Deny with reason…` (selecting it opens an optional inline reason input; `n` or `Esc` denies
   immediately).
4. Trigger `exit_plan_mode` in Plan mode: the plan scrolls with `PgUp`/`PgDn` inside the same card
   while `Approve plan` / `Reject with feedback…` stay pinned below it.
5. Trigger an AMA work-budget extension: the same card replaces the composer with `Continue` and
   `Stop here` (no `z` custom row).
6. Have two requests wait at once (two child Agents asking, or a question from another client
   while a permission is open). The card shows one, then the next once it is answered; neither Run
   is left waiting.

## Shortcuts, steer and focus model

In the capture:

- `run` shows `Enter:queue │ Alt+Enter:steer │ Shift+Tab:mode │ Ctrl+C:stop │ Ctrl+\:sessions` in
  environments without Kitty/WT_SESSION `Ctrl+Enter` support (and `Ctrl+Enter:steer` in terminals
  that report support).
- `done` shows `Enter:send │ Tab:transcript │ Ctrl+\:sessions │ ?:shortcuts` in fullscreen, and omits
  `Tab:transcript` in inline mode (committed scrollback cannot be modified in place).
- `fullscreen-done-focus` (after pressing `Tab` on `done`) dims the composer border, highlights the
  focused transcript row with accent text and full-width band, and updates the key line to
  `↑↓:select │ Enter:expand │ c:copy │ f:fork │ r:rewind │ Esc:input`; pressing `Esc` returns focus
  to the composer.

By hand:

1. During a running turn, type text and press `Ctrl+Enter` (or `Alt+Enter` over SSH/tmux): the text
   submits with steer delivery immediately instead of waiting for the next turn.
2. In fullscreen with transcript history, press `Tab` (when autocomplete is closed): composer dims,
   transcript gains focus, `↑`/`↓` move row selection, `Enter` expands/collapses tool or thinking
   digests, `c` copies the selected row, and `Esc` returns focus to the composer.
   Select an older assistant row and press `f`: a new Session opens holding the conversation up to
   the end of that row's turn. Press `r` on an older row: a confirmation names the turn, and
   accepting drops every later turn. `r` on the newest turn reports there is nothing to rewind.
3. Single-click a digest row in fullscreen: moves focus to the transcript, selects the row, and
   toggles expansion.
4. Verify `Ctrl+\` / `Ctrl+G`, `Ctrl+N`, `Ctrl+R`, `Ctrl+Q` invoke `/sessions`, `/new`, `/resume`,
   `/exit` while `Ctrl+W`, `Ctrl+E`, `Ctrl+T` and composer `Shift+Tab` remain unchanged.

## Fullscreen diff viewer (U11)

In the capture:

- `fullscreen-done-expanded` (pressing `Tab`, stepping `↑` to `◆ Edited 2 files +10 -1`, and
  pressing `Enter`) expands ONLY the `Edited` digest (leaving sibling `◆ Ask 2 questions` collapsed),
  shows per-file line counts, red/green inline diff lines (keeping red/green text on tinted rows
  while selected), `Enter for fullscreen diff`, and key hints `Enter:full diff │ Space:collapse`.
- `fullscreen-diff` (pressing `Enter` again and `→` to switch to `src/collision.ts`) shows the
  fullscreen diff overlay with header `◆ Diff · src/collision.ts +1 -1`, file tabs (`1 src/tank.ts`,
  `2 src/collision.ts`, `All`), `[2/2]` counter, red/green tinted diff rows, and footer hints
  `↑↓/PgUp/PgDn:scroll │ ←→/Tab:file │ a:all files │ Esc:back`.

By hand:

1. On a focused `Edited` digest row (in fullscreen transcript focus or `Ctrl+O`), press `Enter` once
   to expand inline and `Enter` again to open fullscreen diff (or press `d` directly while collapsed).
2. Switch files with `←`/`→`, `Tab`/`Shift+Tab`, or `1`–`9`; press `a` to toggle combined all-files
   view; scroll with `↑`/`↓`/`j`/`k`/`PgUp`/`PgDn`/`Home`/`End`; press `Esc` or `q` to return to
   the transcript with row selection preserved.

## Welcome screen, changelog viewer and `/worktree` (U10)

In the capture:

- `fullscreen-welcome` centers the KODAX logo, four actions (`Resume session Ctrl+R`, `New worktree
  /worktree`, `Changelog /changelog`, `Quit Ctrl+Q` — no `Ctrl+W`), the bordered composer with
  `deepseek-flash · accept-edits`, and the version at bottom-right; no top bar, hint line, or legacy
  session banner appears.
- `fullscreen-changelog` (navigating `↑`/`↑`/`Enter` on `Changelog`) opens the scrollable changelog
  overlay for the current version from the packaged `CHANGELOG.md`; `Esc` returns cleanly to the
  welcome screen.
- `inline-welcome` commits a compact TUI v2 logo + version + shortcut header once into scrollback
  above the bordered composer, with no double-painting or leftover rows on `inline-run`.
- `fullscreen-run` starts directly with the TopBar and user prompt band (no legacy metadata banner).

By hand:

1. On the welcome screen, press `↑`/`↓`/`Tab` to move through the four actions; `↓` past `Quit` or
   `Esc` returns focus to the composer.
2. Select `New worktree` (or run `/worktree` / `/worktree feat-test`): `/worktree` lists existing
   git worktrees; supplying a name creates a sibling worktree via `git worktree add` and prints
   `Now working in <path> (new session).` Ask "what is the current directory?": the answer is the new
   worktree. `/resume <previous id>` (printed when the old session had messages) returns to the old
   session and its directory.
3. Run `/changelog` anywhere during a session: opens the scrollable current-version changelog
   overlay (`↑`/`↓`/`PgUp`/`PgDn`, `Esc`/`q` to close).

## Terminal title, OSC 7501 and out-of-focus notifications (U15)

In the capture / raw ANSI log:

- Fullscreen writes CSI `22;0t` on start, updates OSC 0 titles (`<status> <session> · <project>`)
  with braille spinner frames while running, `!` while waiting on the ask card, no icon when idle,
  and restores the original title with CSI `23;0t` on exit.
- Inline (`KODAX_FULLSCREEN=0`), SSH and tmux suppress braille spinner frame churn and only write
  when status or title text changes.

By hand:

1. Start KodaX in a local fullscreen terminal, switch to another window while a permission prompt is
   pending: after ~6s, an OSC 9 notification (or BEL on older terminals, tmux passthrough under
   tmux) triggers; refocusing before 6s cancels it.
2. Start with `KODAX_DISABLE_TERMINAL_TITLE=1`: verify KodaX emits no OSC 0 / CSI 22;0t title
   writes.
3. Run in an OSC 7501-capable terminal (e.g. Ghostty / WezTerm / query-responding terminal): verify
   the leading icon is omitted from OSC 0 while OSC 7501 reports `working` / `blocked` / `idle` /
   `error` and `clear` on exit.
4. In inline mode, press `Ctrl+O` twice: the title keeps its text and, in an OSC 7501 terminal, stays
   without the leading icon.
5. Switch to another window and let a Run fail (for example with an invalid API key): the
   notification reads `Failed: …`, never `Completed: …`.

---

## U14: Session Title Generation, `titleSource`, `session.rename` & `/rename`

### Automated checks

```bash
npx vitest run src/session-title.test.ts src/repl-host/plane.test.ts src/repl-host/sessions.test.ts src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts packages/repl/src/ui/view-models/shell-chrome.test.ts packages/repl/src/interactive/storage.test.ts packages/coding/src/prompts/session-assist.test.ts
node --test tests/bundled-manual-budget.test.mjs
npm run test:repl-tui-capture:built
```

- `src/session-title.test.ts`: input truncation (~1,200 chars), framed first-turn & conversation prompt
  builders, single-line/quote/markdown/think-tag/ANSI/bidi sanitization, 80-char storage cap, and
  `fastProvider`/`fastModel` → `KODAX_FAST_*` → current model resolution.
- `src/repl-host/plane.test.ts`: real v2 Host parallel first-turn auto-title (`titleSource: 'generated'`),
  manual `renameSession(id, title)` (`custom`), regenerated `renameSession(id)` (`custom`), protection
  of custom titles across later turns, side-chat exclusion, a title typed while a regenerated title is
  in flight is kept, and a title or suggestion request that times out is logged as a `warn` diagnostic
  and leaves the Session unchanged.
- `packages/repl/src/interactive/storage.test.ts`: a renamed title and its `titleSource` survive a
  restart and a later save from an older snapshot.
- `packages/repl/src/ui/view-models/shell-chrome.test.ts`: `truncateTopBarTitle` 40-column display cap.
- PTY capture: `fullscreen-run.png` and `fullscreen-done.png` display the live Host-generated title
  `坦克对战：TypeScript + Vite` in the TopBar.
- Prompt eval `benchmark/session-title.eval.ts` (2026-12-05, round `main`; `zhipu/glm53flash`,
  `ds/flash`, `kimi`; 12 cases × 2 samples; baseline = the previous prompt, candidate = the
  `session-assist.md` prompt; blind review). Blind review: candidate 71/72, baseline 65/72. All
  checks passed: candidate 64/72, baseline 61/72. Every non-empty title named the topic. No title
  answered the question or obeyed the injection. The remaining failures:
  - empty titles from `kimi`: baseline 7, candidate 1. `kimi` spends the 128-token cap on hidden
    reasoning even with reasoning off, and production then keeps the first-input title.
  - the length check flags mixed-script Chinese titles over 20 characters, such as
    `Python 中 list 与 tuple 的区别`.
  Verdict: `recommend-ship`. Raw dumps are in `<tmp>/kodax-eval-dumps/session-title/`.

---

## U16: Next-Step Suggestions

### Automated checks

```bash
npx vitest run src/next-step-suggestion.test.ts src/repl-host/plane.test.ts src/repl-host/view.test.ts packages/coding/src/agent-runtime/prompt-cache-warmer.test.ts src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts packages/repl/src/ui/utils/prompt-input-controller.test.ts packages/repl/src/ui/components/InputPrompt.test.tsx
npm run test:repl-tui-capture:built
```

- `src/next-step-suggestion.test.ts`: sanitization (`NONE` / prefix / quote / think-tag / control /
  bidi stripping), prompt-cache hit-rate sufficiency (`>= 50%` cached read/write), acceptance
  detection, and ignore backoff + reset on accept.
- `src/repl-host/plane.test.ts`: real v2 Host cache-reusing suggestion after a completed Run,
  immediate clear on next input, `config.update({ nextStepSuggestion: false })` toggle, `plan`
  mode skip, and no suggestion after an SDK Run (`runtime.runs.start`) the user did not type.
- `packages/coding/src/agent-runtime/prompt-cache-warmer.test.ts`: the captured request is handed over
  once and only the 16 most recent Sessions are kept.
- `packages/repl/src/ui/utils/prompt-input-controller.test.ts`: `Tab` and `→` fill ghost suggestion
  on empty input, empty `Enter` does not submit, typing dismisses ghost text.
- PTY capture: `fullscreen-done.png` and `inline-done.png` render `把关卡做成可编辑的 JSON` as dim
  ghost text inside the composer; `→` fills it into the buffer.
- Prompt eval `benchmark/next-step-suggestion.eval.ts` (2026-12-05, round `main`; `zhipu/glm53flash`,
  `ds/flash`, `kimi`; 10 cases × 2 samples). Each request carries the real worker system prompt, the
  production tools and the prior turns, followed by the instruction. Baseline is the previous
  instruction and candidate is the `session-assist.md` instruction. The review was blind.
  - Overall: both arms pass 52/60.
  - Follow-up cases: 35/36 in each arm.
  - `NONE` cases: 17/24 in each arm.
  - Model shifts: `zhipu/glm53flash` went from 14/20 to 16/20 and `ds/flash` from 18/20 to 16/20. `kimi`
    scored 20/20 in both arms.
  - No reply called a tool or ran onto several lines.
  - Weak spot in both arms: after a quick factual answer (`S4` en, `S9` zh), models often still
    suggest a plausible follow-up question.
  Verdict: `recommend-ship`, because the ADR-033 rewrite performs the same as the previous
  instruction. Raw dumps are in `<tmp>/kodax-eval-dumps/next-step-suggestion/`.

---

## U12: Right Task Panel (>=120 cols), Narrow/Inline Summary & `backgroundShells` Lifecycle

### Automated checks

```bash
npx vitest run packages/coding/src/tools/background-shells.test.ts src/session-wake.shells.test.ts src/repl-host/plane.test.ts src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts packages/repl/src/ui/components/task-panel-model.test.ts packages/repl/src/ui/components/TaskPanel.test.tsx packages/repl/src/ui/view-models/shell-chrome.test.ts packages/repl/src/ui/components/ShellChrome.test.tsx
npm run test:repl-tui-capture:built
```

- `packages/coding/src/tools/background-shells.test.ts` & `src/session-wake.shells.test.ts`:
  finished background shells retain `status` (`done | failed | stopped`), `exitCode`, and `endedAt`
  (capped at 50 newest-first), while `listRunning()` / `/bg` / `/exit` count only running shells.
- `packages/repl/src/ui/components/task-panel-model.test.ts` & `TaskPanel.test.tsx`:
  merged todo/subagent/background shell ordering, `>=120` column auto-visibility, narrow/inline
  summary text, `TaskPanel` + `TaskPanelOverlay` rendering, and friendly missing-outputFile preview.
- PTY capture (`fullscreen` 120×36, `narrow` 96×36, `inline` 120×36):
  - `fullscreen-run.png` & `fullscreen-done.png`: right 36-column Task Panel renders with todos
    retained after the Run completes.
  - `fullscreen-panel.png`: `Tab` moves focus to the right panel (accent border, `›` selection,
    `↑↓:select │ n:new │ Esc:input`).
  - `narrow-done.png` & `narrow-tasks.png`: <120 columns hides the right panel, displays
    `Tasks 0/3 · /tasks` in the TopBar, and `/tasks` opens the Task Panel overlay.
  - `inline-done.png`: renders compact `◆ Tasks 0/3 · /tasks` above the composer.

By hand:

1. Start two background commands, select the older one in the panel, and let the newer one finish:
   the selection stays on the same command, and `x` stops that one.
2. Make the list taller than the panel (many todos): moving with `↓` scrolls the list so the
   selected row stays in view, in the right panel and in `/tasks`.
3. A background command printing OSC title or clipboard sequences shows as plain text in the
   output viewer and does not retitle the terminal.

---

## U13: Subagent Conversation View

### Automated checks

```bash
npx vitest run src/runtime-daemon/host-actor-view.test.ts src/repl-host/plane.test.ts packages/repl/src/ui/components/ActorConversationOverlay.test.tsx src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts
```

- `src/runtime-daemon/host-actor-view.test.ts`: projects `AgentDetail` turns, live progress,
  outputs, errors, and mailbox messages into `ViewItem` streams and pushes `view.patch` on actor
  events.
- `src/repl-host/plane.test.ts`: spawns a real child actor on a v2 Host, verifies `listTaskAgents`
  and live `observeActor` (`view.subscribe` actor target) receive objective + assistant output and
  transition to `done`.
- `packages/repl/src/ui/components/ActorConversationOverlay.test.tsx`: renders subagent header,
  actor path, wrapped conversation items, `x:stop` while running, and `Esc:back`.

---

## U17: Session List (`Ctrl+\` / `Ctrl+G`), `lastRun.summary` & Pending Badges

### Automated checks

```bash
npx vitest run packages/repl/src/ui/components/session-list-model.test.ts packages/repl/src/ui/components/SessionListPane.test.tsx src/repl-host/plane.test.ts src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts
npm run test:repl-tui-capture:built
```

- `packages/repl/src/ui/components/session-list-model.test.ts` & `SessionListPane.test.tsx`:
  grouping (`Needs you` / `Running` / `Idle`), side-chat & archived exclusion, current-project vs
  all-projects toggle, `lastRun.summary` preview, direct approval action extraction, and
  same-project pending count calculation (`countOtherPendingSessions`).
- `src/repl-host/plane.test.ts`: live `observeHost` stream and `lastRun.summary` populated when a
  Run completes on a real v2 Host.
- PTY capture: `fullscreen-sessions.png` verifies `Ctrl+G` opens `SessionListPane` in the left
  main pane while TopBar and the right 36-col Task Panel remain fixed, displaying the current
  session card with `lastRun.summary`.

By hand (two Sessions in one project, the other one waiting):

1. A permission whose command or plan fits in 8 lines shows it in the preview with `1-3` actions.
   A longer plan shows its first 8 lines, no actions, and opens the full card on `Enter`.
2. A single-choice question answers with the option's value; a multi-select question has no number
   keys and opens the full card on `Enter`.
3. `r` appears only for a pending question that takes text. On an idle Session it does nothing;
   switching there takes `Enter`. An answer another client already gave reports that.
4. Run `kodax host restart`. Each Session card still shows the summary of its last Run.

---

## U18: Side Chat Left-Pane Placement

### Automated checks

```bash
npx vitest run packages/repl/src/ui/components/SideChatPanel.test.ts packages/repl/src/ui/utils/prompt-input-controller.test.ts
npm run test:repl-tui-capture:built
```

- PTY capture: `fullscreen-side.png` verifies `/side` opens `SideChatPanel` inside the left main
  pane while TopBar and the right 36-col Task Panel remain fixed, and `Esc` returns cleanly to the
  parent session.

---

## U19: Documentation, Full PTY Acceptance & Bundle Cap Verification

### Automated checks

```bash
npm run build
npm run typecheck:src
node --test tests/bundled-manual-budget.test.mjs
npm run test:repl-pty:built
npm run test:repl-tui-capture:built
```

- Core docs updated: `docs/CLIENT_CONTRACT.md`, `docs/HLD.md`, `docs/DD.md`, `CHANGELOG.md`,
  `public_docs/configuration/config-files.{md,zh-CN.md}`, `public_docs/getting-started/quickstart.{md,zh-CN.md}`,
  `public_docs/sdk/host-client.{md,zh-CN.md}`, and `public_docs/sdk/host-protocol-reference.md`.
- Full PTY acceptance (`npm run test:repl-pty:built`): 51/51 checks passed (31 Ink + 20 Classic)
  against a real v2 Host after updating TUI v2 chrome/digest/queue/prompt matchers.
- Screen capture (`npm run test:repl-tui-capture:built`): 32/32 PNG stages passed across
  `fullscreen` (120×36), `narrow` (96×36), and `inline` (`KODAX_FULLSCREEN=0`).
- CLI bundle size: `dist/kodax_cli.js` is 5,309 kB, staying within the ADR-086 tripwire (5,326 KiB).
- SSH / tmux / inline degradation verified via `packages/repl/src/tui/terminal-title.test.ts` and
  `terminal-notifications.test.ts` (9/9 passed: no title animation under SSH/tmux/inline, tmux DCS
  passthrough for OSC 9 notifications, `KODAX_DISABLE_TERMINAL_TITLE=1` silences title writes). Note:
  live remote SSH visual spot-check remains manual on a remote SSH host.
