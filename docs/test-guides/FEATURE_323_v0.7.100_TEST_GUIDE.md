# FEATURE_323 Session wake — test guide

A Session starts a turn without the user when background work ends or reports, a monitor prints,
a schedule fires or another Session sends a message. Stop ends the turn only. Decision: ADR-096;
design: HLD §8 and DD §10 "Session wake"; client contract: CLIENT_CONTRACT "会话唤醒、后台工作与定时任务";
embedder guide: `public_docs/sdk/host-client.md#background-work-wakes-and-schedules`.

## Automated checks

```powershell
npx tsc -b tsconfig.build.json
npx tsc -p tsconfig.check.json --noEmit
npx tsc -p tsconfig.test.json --noEmit
node node_modules/vitest/vitest.mjs run src/session-wake.test.ts src/session-wake.runtime.test.ts src/session-wake.agents.test.ts src/session-wake.shells.test.ts src/session-wake.schedules.test.ts src/session-wake.messages.test.ts src/session-schedules.test.ts packages/coding/src/tools/agent-collaboration.test.ts packages/coding/src/tools/run-workflow.test.ts packages/coding/src/tools/background-shells.test.ts packages/coding/src/tools/bash.background-session.test.ts packages/coding/src/tools/schedules.test.ts packages/coding/src/tools/sessions.test.ts packages/repl/src/commands/background-command.test.ts src/runtime-daemon/host-rpc.test.ts src/host-protocol/methods.test.ts src/host-protocol/reference-doc.test.ts src/host-protocol/scenario.contract.test.ts src/sdk-client.task-results.test.ts src/sdk-client.workflow-product-settings.test.ts packages/coding/src/agent-runtime/actor-runtime.test.ts
```

Run vitest from the repository root; package directories give false failures.

What they cover:

- `session-wake.test.ts`: the inbox: duplicate ids, the 50-wake cap and the dropped count, the
  automatic-turn limit, holds and their release by user input, persistence.
- `session-wake.runtime.test.ts`: an idle Session starts a turn; a busy one takes the wake at its
  next step; a restart delivers once; the `client` hold and its release.
- `session-wake.agents.test.ts`: a Run ends without waiting for its child, whose result then starts
  a turn; Stop leaves the child running, even mid-request, and hands its result to the next input.
- `actor-runtime.test.ts`: a child's Provider requests follow its own turn, not the Run that
  spawned it; a child aborted from elsewhere fails rather than completing empty.
- `controller.test.ts`, `sdk-runtime.actor-stop.test.ts`: stopping a child Agent's Run ends the
  Agents it started as `interrupted`; a late Stop for an ended turn leaves them running.
- `agent-collaboration.test.ts`, `run-workflow.test.ts`: without a Host, `spawn_agent` and
  `run_workflow` wait for the result in the tool call.
- `session-wake.shells.test.ts`: a background command outlives its turn and its end starts one; Stop
  holds the end notice until the next input; a stopped command is not announced; a monitor's lines
  start a turn; the idle Host counts a running command as pending work.
- `session-wake.schedules.test.ts`: a schedule made by the model fires after a restart, once; the
  turn it starts cannot create schedules; the client `schedule.*` methods and their errors.
- `session-wake.messages.test.ts`: `list_sessions` hides the sender; a message to a never-run
  Session waits for its first input; a later one starts a turn there; refusals say why.
- `host-rpc.test.ts`: `schedule.*` and `session.background.stop` over v2, including resends.
- `scenario.contract.test.ts`: a schedule made by one client is listed by another and deleted once;
  stop-all is safe to resend. Runs over memory, stdio and IPC.
- `sdk-client.task-results.test.ts`: a child's result card survives the wake that reports it.
- `sdk-client.workflow-product-settings.test.ts`: a Workflow a client started ends without
  starting a turn.

Prompt eval (paid, not in CI): `benchmark/session-wake-prompt.eval.ts`, Layer 2, 13 cases. The
2026-12-03 run (glm-5.3-flash, deepseek-flash, kimi-for-coding; 2 samples) and its round-2 re-run of
the peer-message cases after the delivered message gained its "not from the user" note ended in
recommend-ship.

## Manual checklist

Use a scratch project and a configured provider.

1. **Background command.** In the REPL ask: "run `sleep 20 && exit 3` in the background and tell me
   how it ends". Expect the turn to end at once; about 20 seconds later a new turn starts by itself
   and reports exit code 3. No polling tool calls in between.
2. **Stop keeps background work.** Ask for `sleep 30` in the background, then press Esc during the
   turn. `/bg` lists the command. When it ends, no turn starts. Type anything: that turn reports how
   the command ended.
3. **Stop background work.** Start two background commands. `/bg stop <id>` stops one; `/bg stop all`
   stops the rest. Neither starts a turn.
4. **Monitor.** Ask: "start a monitor that prints `tick` every 5 seconds for 20 seconds". Expect
   turns that mention the ticks, then one that says the monitor ended.
5. **Schedule.** Ask: "in 2 minutes, remind me to stretch". `schedules` (ask the model) lists it.
   After 2 minutes a turn starts with the reminder. Ask that turn to schedule another: it is refused.
6. **Missed schedule.** Create a one-minute schedule on a daemon Host, stop the Host before it fires,
   wait two minutes, start the Host. Expect exactly one turn for it.
7. **Message between Sessions.** Open two Sessions on one daemon Host and run one turn in each. In
   the first ask: "tell the other Session that the build is green". The second Session starts a turn
   with the message and does not treat it as the user's instruction.
8. **Wake limit.** Ask for a monitor that prints a line every 2 seconds for 2 minutes. After 20
   automatic turns the view shows the wakes held with reason `limit`; typing releases them.
9. **Exit.** With a background command running, `/exit` lists the work and asks. On the REPL's own
   local Host the choices are "Stop it and exit" and "Do not exit". On a daemon Host there is also
   "Keep it running in the Host and exit": the command keeps running and the Host does not idle-exit
   until it ends. "Do not exit" or Esc keeps the REPL open. Archiving the Session stops its command.
10. **No Host.** `kodax -p "spawn a child agent to list the files here, then summarize"` (in-process)
    returns after the child's result is in the answer, with no child left running.

## Known gaps

- A stop-all during a Run whose save is late fails that Run through the Actor durability fence.
- Background commands and monitors do not survive a Host restart; their undelivered end notices do.
