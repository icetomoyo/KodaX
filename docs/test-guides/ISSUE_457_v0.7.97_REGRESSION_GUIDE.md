# Issue 457: A2A serving no longer holds Host startup

Fixed in `v0.7.97-rc.7`. Automated tests cover the task-file writes, the
supervisor and a busy port on a real Host. Run these steps on an installed
build before release.

## Contract

- A2A serving never decides whether the Host starts. Host startup waits
  at most 3 seconds for it.
- Outbound Agents finish their initial reconcile before the Host is ready.
  If the whole reconcile throws, the Host starts without it.
- A serving failure is the `a2a` integration diagnostic with
  `code: 'activation-failed'`. Its message says what failed, that KodaX
  keeps working, and how to fix it.
- Serving retries after 30 s, 60 s, 120 s, then every 5 minutes, and at
  once when `a2a.json` changes.

## Setup

- A KodaX build that contains the fix, with no Host running
  (`kodax daemon stop`).
- `~/.kodax/integrations/a2a.json` with a `server` block that listens on
  `127.0.0.1:8893` and serves one local Agent, as in the original report.

## Cases

### 1. Many interrupted tasks

1. Start KodaX and send several messages to the served Agent from an A2A
   client, then stop the Host while a task is still running.
2. Repeat until `tasks.json` in the task store holds many unfinished tasks,
   or copy in the reporter's large `tasks.json`.
3. Start `kodax`.
4. Expected: the prompt appears within a few seconds. The unfinished tasks
   are now `failed` with "Runtime execution was interrupted before A2A
   recovery."

### 2. Busy port

1. Hold the port: `node -e "require('net').createServer().listen(8893, '127.0.0.1')"`.
2. Start `kodax`.
3. Expected: the prompt appears. A yellow "A2A serving notice" names port
   8893, `server.listen.port`, the `a2a.json` path and a free port.
4. Run `/status`. Expected: the same text on a `Notice:` line.
5. Ask KodaX to change the A2A port to the free port it named.
6. Expected: within a few seconds the Card answers on the new port
   (`/.well-known/agent-card.json`), with no restart.

### 3. Port freed later

1. Repeat case 2 up to step 3, then stop the process holding 8893.
2. Expected: within 30 seconds the Card answers on 8893.

### 4. Task store held by another server

1. Run `kodax a2a serve` in another terminal with the same task store.
2. Start `kodax`.
3. Expected: the prompt appears, and the notice says the task store is in
   use by another KodaX A2A server.
4. Stop `kodax a2a serve`. Expected: the Host serves within 5 minutes, or
   at once after any edit to `a2a.json`.

### 5. Unreadable task file

1. Stop the Host and replace `tasks.json` with `{`.
2. Start `kodax`.
3. Expected: the prompt appears, and the notice names `tasks.json` and
   suggests renaming it. The file is not changed.
4. Rename it to `tasks.json.bak`, then edit `a2a.json` (any change).
5. Expected: serving starts with an empty task history.
