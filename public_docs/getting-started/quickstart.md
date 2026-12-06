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
| `Tab` / `Shift+Tab` | Select a message to expand, copy, fork or rewind it, then the right task panel (>=120 cols); on empty composer, `Tab` or `→` fills the next-step suggestion |
| `Ctrl+Enter` / `Alt+Enter` | Steer a running turn with a mid-turn follow-up |
| `Ctrl+\` / `Ctrl+G` | Open the live Session List in the left pane (`↑↓` preview, `Enter` switch, `1-9` direct approve, `a` toggle all projects) |
| `Ctrl+O` | Full-screen detail view to read and search everything (`Ctrl+F`); the message keys match `Tab` |
| `/tasks` | Open the Task Panel overlay (todos, subagents, background commands) on narrow/inline terminals |
| `/rename [title]` | Rename the current session (or omit title to regenerate) |
| `/side [question]` | Open a side chat in the left pane (`Esc` returns, `/side end` discards) |
| `/changelog` | View release notes for the current version |
| `?` | Show all shortcuts and current provider/model/session info |

## Run a one-shot CLI task

```bash
kodax "Review this repository and summarize the architecture"
kodax -c "Find the riskiest parts of src/"
kodax -c "Give me concrete fix suggestions"
```

## Basic workflow

Current unreleased sources also support `kodax --work-mode agent` and
`kodax --work-mode coding` (default). `--work-mode script` is kept as the old
name for coding with the experimental script-only tool mode.
In the REPL, `/work-mode` shows the choice and `/work-mode agent` changes it while
idle. This is separate from `/mode` permission profiles; it does not grant tool
authority. Shared-session applications use the SDK Session setting described in
the [Host client guide](../sdk/host-client.md#change-settings).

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
