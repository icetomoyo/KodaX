# Quickstart

## Four ways to use KodaX

| Form | Command / Import | When to use it |
|---|---|---|
| **REPL** | `kodax` | Interactive multi-turn coding session with streaming UI, permissions, slash commands |
| **CLI** | `kodax -p "your task"` | One-shot scripted task, CI runs, batch processing |
| **Library** | `import { runKodaX } from '@kodax-ai/kodax'` | Embed in your own tool / agent / web service |
| **Single binary** | `./kodax` | Distribute to machines that don't have Node installed |

## Start in REPL

```bash
kodax
```

Then ask naturally inside the REPL:

```
Read package.json and summarize the architecture
/mode
/help
```

Shift-Tab cycles Plan → Edits → Auto[LLM] → Full Access while Shift+Enter
inserts a newline.

### Key TUI shortcuts & commands

| Shortcut / Command | Action |
|---|---|
| `Tab` | Move focus from the composer to the messages, then the right task panel (>=120 cols); accepts the autocomplete while its list is open; on empty composer, `Tab` or `→` fills the next-step suggestion |
| `Shift+Tab` | Cycle the permission mode, whatever has focus |
| `Enter` / `Space` | Expand or collapse the selected message; on an `Edited` line, `Space` lists each file's changes and `Enter` opens the full-screen diff |
| `Esc` | Back out one level: close the top overlay, then clear the selection or search, then return focus to the composer. Two presses in the composer stop a Run |
| `Ctrl+C` | Clear the input; during a Run, stop it; when idle and empty, press it again while the hint shows to exit |
| `Home` / `End`, `Alt+←→` / `Ctrl+←→` | In the composer, line start and end, and word jumps |
| `Ctrl+Enter` / `Alt+Enter` | Steer a running turn with a mid-turn follow-up |
| `Ctrl+\` / `Ctrl+G` / `Ctrl+R` | Open the live Session List in the left pane (`↑↓` preview, `Enter` switch, `1-9` direct approve, `a` toggle all projects) |
| `Ctrl+O` | Full-screen detail view to read and search everything (`Ctrl+F`, then `n`/`N`); the message keys match `Tab` |
| Lists and overlays | `↑↓` or `j`/`k` move, `PgUp`/`PgDn` page, `g`/`G` or `Home`/`End` jump to the ends, `q` or `Esc` close |
| Mouse | The wheel scrolls the pane under the pointer. Click a task-panel entry, a card option, an autocomplete item, a key on the hint line, `Back to live`, or a file name on an `Edited` line; a click moves focus there and presses `Enter` |
| `/script [on\|off]` | Toggle script tool orchestration (`script_exec`, on by default; changeable while idle; cards collapse code by default) |
| `/tasks` | Open the Task Panel overlay (todos, subagents, background commands) on narrow/inline terminals |
| `/rename [title]` | Rename the current session (or omit title to regenerate) |
| `/side [question]` | Open a side chat in the left pane (`Esc` returns, `/side end` discards) |
| `/changelog` | View release notes for the current version |
| `?` | Show all shortcuts and current provider/model/session info |

The Task Panel keeps active and pending todos, the latest three completed
todos, and all running subagents visible. Select an expand row to see earlier
completed todos or additional finished subagents. The context meter shows usage
against the auto-compaction threshold. In a wide terminal, the top bar also
shows the model's larger context window.

## Run a one-shot CLI task

```bash
kodax "Review this repository and summarize the architecture"
kodax -c "Find the riskiest parts of src/"
kodax -c "Give me concrete fix suggestions"
```

## Basic workflow

Current unreleased sources support `kodax --work-mode agent` and
`kodax --work-mode coding` (default), plus orthogonal script tool orchestration
controlled by `--script` / `--no-script` and REPL `/script [on|off]` (default
`script` on both work modes, changeable at any idle turn). `--work-mode script`
and `/work-mode script` remain compatibility aliases for coding with script
enabled. In the REPL, `/work-mode` shows the choice and `/work-mode agent`
changes it before the first Run; `script_exec` calls render as collapsible cards.
Both settings are separate from `/mode` permission profiles and do not grant
tool authority. Shared-session applications use the SDK Session settings
described in the [Host client guide](../sdk/host-client.md#change-settings).

1. **Open a project** — Run `kodax` inside your project directory. KodaX
   automatically detects the repo structure and builds a repo-intelligence
   snapshot.
2. **Give a task** — Describe what you want in natural language. Eligible shell
   commands first run in the sandbox. Only a proven pre-start host boundary
   reaches Edits approval or Auto[LLM] review; an Auto denial asks the Agent to
   use a safer route instead of automatically prompting you.
3. **Review changes** — KodaX shows diffs before applying edits. Use Plan mode
   (Shift-Tab) to see a plan before any edits are made.
4. **Run tests** — Ask KodaX to run your test suite and fix failures.
5. **Continue a session** — Sessions persist per project. Use `kodax -r` to
   choose a saved session (`kodax -r <id>` resumes that session), or `kodax -c`
   to continue the latest eligible session. Startup ready and first-history-read
   completion are separate; Issue 371's historical first-read delay remains open.

## Ask a side question while the agent works

In the interactive terminal, type `/side Why check the path first?` or use the alias `/btw`. The main task keeps running. The side chat starts from the committed parent history at the time you open it and remembers your follow-up questions. Type `/side` to return. Reopen it on the same parent branch to continue the discussion. Type `/side end` to close the side chat and delete it. The first answer in a new side chat is slower than later ones, because the model reads the copied parent history once before the cache covers it.

To share a finding, ask “Tell the parent only about the drive-letter case mismatch.” The parent sees that attributed report. The rest of the conversation stays in the side chat. A running parent receives the report at its next available model boundary. An idle parent keeps it for the next run. To request a new run immediately, explicitly say “Tell the parent and ask it to resume now.” A parent requiring fresh authorization keeps the report until an authorized run starts.

## Next steps

- [Configuration files](../configuration/config-files.md) — Core settings and precedence
- [Permissions](../configuration/permissions.md) — Sandbox-first permission profiles
- [Sandbox](../configuration/sandbox.md) — Platform containment and setup
- [SDK overview](../sdk/overview.md) — Embed KodaX in your own application
